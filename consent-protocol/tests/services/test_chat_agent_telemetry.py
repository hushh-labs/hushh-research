"""Phase 2 telemetry tests: Agent One tool attribution, bridge spans, and specialist chats."""

from __future__ import annotations

import asyncio
import json
import pathlib
import re
import sys
import time
from collections.abc import AsyncGenerator
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types as genai_types

from hushh_mcp.adk_bridge import dispatch as dispatch_mod
from hushh_mcp.adk_bridge.contract import A2AAuthorityContext, A2ATask, SpecialistTurnResult
from hushh_mcp.consent.token import issue_token
from hushh_mcp.constants import ConsentScope
from hushh_mcp.hushh_adk import product_activity as sdk
from hushh_mcp.hushh_adk import turn as adk_turn
from hushh_mcp.services import product_activity as sink
from hushh_mcp.services.chat_key import ChatHistoryUpdatingError, ChatKeyUnavailableError
from hushh_mcp.services.plg_catalog import (
    STATIC_MEASURED_RUNTIME_TOOLS,
    action_descriptor,
    activity_catalog,
    runtime_descriptor,
)


class _SingleTextLlm(BaseLlm):
    """Deterministic BaseLlm participant for real ADK Runner + ProductActivityPlugin runs."""

    model: str = "test-single-text-llm"
    reply: str = "Done."

    async def generate_content_async(
        self, llm_request: Any, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        _ = (llm_request, stream)
        yield LlmResponse(
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text=self.reply)],
            ),
            turn_complete=True,
        )


class _FakeChatStore:
    def __init__(self) -> None:
        self.added: list[dict[str, Any]] = []

    async def prepare_turn(
        self, *, user_id: str, message: str, conversation_id: str | None = None
    ) -> Any:
        _ = (user_id, message)
        return SimpleNamespace(conversation_id=conversation_id or "conv-1", history=[])

    async def add_message(
        self,
        *,
        conversation_id: str,
        user_id: str,
        role: str,
        content: str,
        status: str,
        model: str | None = None,
    ) -> None:
        self.added.append(
            {
                "conversation_id": conversation_id,
                "user_id": user_id,
                "role": role,
                "content": content,
                "status": status,
                "model": model,
            }
        )


def _stub_win32_fcntl(monkeypatch: pytest.MonkeyPatch) -> None:
    if sys.platform == "win32" and "fcntl" not in sys.modules:
        monkeypatch.setitem(
            sys.modules,
            "fcntl",
            SimpleNamespace(
                LOCK_EX=2,
                LOCK_SH=1,
                LOCK_UN=8,
                LOCK_NB=4,
                flock=lambda *_args, **_kwargs: None,
            ),
        )


@pytest.mark.parametrize("environment", ["dev", "uat", "production"])
def test_runtime_aliases_and_static_tools_resolve_across_all_environments(environment: str):
    activity_catalog.cache_clear()
    catalog = activity_catalog(environment)

    # Runtime LlmAgent(name=...) aliases must resolve unambiguously in every lane.
    assert catalog["aliases"]["one"] == {"agentId": "agent_one", "actionId": "agent:agent_one"}
    assert catalog["aliases"]["nav"] == {"agentId": "agent_nav", "actionId": "agent:agent_nav"}
    assert catalog["aliases"]["connections"] == {
        "agentId": "agent_connections",
        "actionId": "agent:agent_connections",
    }
    assert catalog["aliases"]["connected_systems"] == {
        "agentId": "agent_connected_systems",
        "actionId": "agent:agent_connected_systems",
    }
    assert catalog["aliases"]["location_agent"] == {
        "agentId": "agent_location",
        "actionId": "agent:agent_location",
    }
    assert catalog["aliases"]["memory_agent"] == {
        "agentId": "agent_personal_information",
        "actionId": "agent:agent_personal_information",
    }

    assert runtime_descriptor("one") == {
        "id": "agent:agent_one",
        "agentId": "agent_one",
        "label": "Agent One",
        "kind": "agent",
        "proof": "execution_observed",
    }
    assert runtime_descriptor("nav") == {
        "id": "agent:agent_nav",
        "agentId": "agent_nav",
        "label": "Consent Center Agent",
        "kind": "agent",
        "proof": "execution_observed",
    }
    assert runtime_descriptor("connections") == {
        "id": "agent:agent_connections",
        "agentId": "agent_connections",
        "label": "Connections Agent",
        "kind": "agent",
        "proof": "execution_observed",
    }

    # Verify all manifest-declared agent_connections tools resolve under runtime name="connections".
    connections_tools = [
        row["label"]
        for row in catalog["actions"]
        if row["id"].startswith("tool:agent_connections:")
    ]
    assert len(connections_tools) >= 8
    for tool_name in connections_tools:
        resolved = runtime_descriptor("connections", tool_name)
        assert resolved is not None, tool_name
        assert resolved["id"] == f"tool:agent_connections:{tool_name}"
        assert resolved["agentId"] == "agent_connections"
        assert resolved["proof"] == "execution_observed"

    # Manifest-declared tool on Agent One.
    propose_loc = runtime_descriptor("one", "propose_location_action")
    assert propose_loc is not None
    assert propose_loc["id"] == "tool:agent_one:propose_location_action"
    assert propose_loc["agentId"] == "agent_one"
    assert propose_loc["proof"] == "execution_observed"

    # Static allowlisted delegation & workspace tools on root Agent One.
    for tool_name in STATIC_MEASURED_RUNTIME_TOOLS["agent_one"]:
        resolved = runtime_descriptor("one", tool_name)
        assert resolved is not None, tool_name
        assert resolved["id"] == f"tool:agent_one:{tool_name}"
        assert resolved["agentId"] == "agent_one"
        assert resolved["kind"] == "tool"
        assert resolved["proof"] == "execution_observed"

    # Personal World Model subagent static tools.
    for tool_name in STATIC_MEASURED_RUNTIME_TOOLS["one_personal_world_model"]:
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


def test_static_measured_runtime_tools_match_authored_one_adk_tools(monkeypatch):
    """Drift guard: every static allowlisted tool name must exist in authored runtime code."""
    _stub_win32_fcntl(monkeypatch)
    from hushh_mcp.one_adk import agent_tree
    from hushh_mcp.services.connections_chat_service import ConnectionsChatService

    root = pathlib.Path(__file__).resolve().parents[2] / "hushh_mcp"
    one_agent = agent_tree.build_one_text_agent(model="gemini-2.5-flash")
    authored_names: set[str] = set()
    for tool in one_agent.tools:
        name = getattr(tool, "name", None) or getattr(tool, "__name__", None)
        if isinstance(name, str) and name:
            authored_names.add(name)

    connections_tool_names = set(
        ConnectionsChatService(service=SimpleNamespace(), chat_store=_FakeChatStore())  # type: ignore[arg-type]
        ._build_tools("drift-check-owner")
        .keys()
    )

    source_blobs = [
        path.read_text(encoding="utf-8", errors="ignore")
        for directory in (root / "one_adk", root / "agents")
        for path in directory.rglob("*.py")
    ]
    combined = "\n".join(source_blobs)

    for owner, tools in STATIC_MEASURED_RUNTIME_TOOLS.items():
        for tool_name in tools:
            if owner == "agent_one" and tool_name in authored_names:
                continue
            if owner == "agent_connections":
                assert tool_name in connections_tool_names, (
                    f"STATIC_MEASURED_RUNTIME_TOOLS['agent_connections'] drifted: {tool_name!r}"
                )
                continue
            pattern = (
                rf"(?:def\s+{re.escape(tool_name)}\s*\("
                rf"|name\s*=\s*['\"]{re.escape(tool_name)}['\"]"
                rf"|['\"]{re.escape(tool_name)}['\"])"
            )
            assert re.search(pattern, combined), (
                f"STATIC_MEASURED_RUNTIME_TOOLS[{owner!r}] drifted: {tool_name!r} not found in one_adk/agents"
            )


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
async def test_real_adk_specialists_emit_single_execution_observed_without_double_counting_or_drops(
    monkeypatch,
):
    """Real non-stubbed ADK wiring for Location, Information, Connections, and Nav."""
    _stub_win32_fcntl(monkeypatch)
    from api.routes.one import information_chat, location_chat
    from hushh_mcp.adk_bridge import register_pod_specialists
    from hushh_mcp.adk_bridge.connections_agent import ConnectionsAgentA2A
    from hushh_mcp.adk_bridge.location_agent import LocationAgentA2A
    from hushh_mcp.adk_bridge.personal_information_agent import PersonalInformationAgentA2A
    from hushh_mcp.agents.nav.agent import build_nav_agent
    from hushh_mcp.services.connections_chat_service import ConnectionsChatService
    from hushh_mcp.services.information_chat_service import InformationChatService
    from hushh_mcp.services.location_chat_service import LocationChatService

    activity_catalog.cache_clear()
    owner_id = "owner-adk-1"
    issued = issue_token(
        user_id=owner_id,
        agent_id="agent_one",
        scope=ConsentScope.VAULT_OWNER,
    )
    consent_token = issued.token

    recorded: list[tuple] = []
    created_plugins: list[sdk.ProductActivityPlugin] = []
    real_plugins = sdk.product_activity_plugins

    def _spy_plugins(owner_agent_id: str | None = None):
        plugins = real_plugins(owner_agent_id)
        for plugin in plugins:
            if isinstance(plugin, sdk.ProductActivityPlugin):
                created_plugins.append(plugin)
        return plugins

    monkeypatch.setattr(adk_turn, "product_activity_plugins", _spy_plugins)
    monkeypatch.setattr(sink, "enabled_for", lambda uid: uid == owner_id)
    monkeypatch.setattr(
        sink,
        "admission",
        lambda _uid: {"generation": "12345678-1234-1234-1234-123456789012"},
    )
    monkeypatch.setattr(sink, "observe", lambda *args: recorded.append(args) or True)

    async def _flush_all() -> None:
        for plugin in created_plugins:
            await plugin.flush()
        await sink.flush_span_tasks()

    fake_llm = _SingleTextLlm(reply="Handled cleanly.")

    # 1. LocationChatService via /api/one/location/chat (normal ADK message turn) -> EXACT 1 pair.
    loc_service = LocationChatService(
        chat_store=_FakeChatStore(),
        model=fake_llm,
        ready=lambda: True,
        tools=[],
    )
    monkeypatch.setattr(location_chat, "_service", lambda: loc_service)
    await location_chat.location_chat(
        location_chat.LocationChatRequest(message="where am i"),
        token_data={"user_id": owner_id, "token": consent_token},
    )
    await _flush_all()
    loc_http = [(r[2], r[3], r[4], r[5]) for r in recorded]
    assert [(a, p, s) for a, p, s, _ in loc_http] == [
        ("agent:agent_location", "started", "execution_observed"),
        ("agent:agent_location", "returned", "execution_observed"),
    ]
    assert loc_http[0][3] == loc_http[1][3]  # single operation_id, zero 2x double-count

    # 2. InformationChatService via /api/one/information/chat -> EXACT 1 pair.
    recorded.clear()
    info_service = InformationChatService(
        chat_store=_FakeChatStore(),
        model=fake_llm,
        ready=lambda: True,
        tools=[],
    )
    monkeypatch.setattr(information_chat, "_service", lambda: info_service)
    await information_chat.information_chat(
        information_chat.InformationChatRequest(message="what is in my memory"),
        token_data={"user_id": owner_id, "token": consent_token},
    )
    await _flush_all()
    info_http = [(r[2], r[3], r[4], r[5]) for r in recorded]
    assert [(a, p, s) for a, p, s, _ in info_http] == [
        ("agent:agent_personal_information", "started", "execution_observed"),
        ("agent:agent_personal_information", "returned", "execution_observed"),
    ]
    assert info_http[0][3] == info_http[1][3]

    # 3. A2A dispatch for agent_location, agent_personal_information, agent_connections -> EXACT 1 each!
    recorded.clear()
    previous = dict(dispatch_mod._REGISTRY)
    try:
        register_pod_specialists()
        conn_service = ConnectionsChatService(
            service=SimpleNamespace(),  # type: ignore[arg-type]
            chat_store=_FakeChatStore(),
            model=fake_llm,
            ready=lambda: True,
        )
        services_by_id = {
            "agent_location": loc_service,
            "agent_personal_information": info_service,
            "agent_connections": conn_service,
        }

        async def _service_for(agent_id: str) -> Any:
            return services_by_id[agent_id]

        dispatch_mod.register_specialist(
            "agent_location",
            lambda task: LocationAgentA2A(service=loc_service).handle(task),
            service_handler=lambda task, svc: LocationAgentA2A(service=svc).handle(task),
        )
        dispatch_mod.register_specialist(
            "agent_personal_information",
            lambda task: PersonalInformationAgentA2A(service=info_service).handle(task),
            service_handler=lambda task, svc: PersonalInformationAgentA2A(service=svc).handle(task),
        )
        dispatch_mod.register_specialist(
            "agent_connections",
            lambda task: ConnectionsAgentA2A(service=conn_service).handle(task),
            service_handler=lambda task, svc: ConnectionsAgentA2A(service=svc).handle(task),
        )
        runtime = dispatch_mod.SpecialistRuntime(owner_id, AsyncMock(), _service_for)
        task = A2ATask(
            user_id=owner_id,
            consent_token=consent_token,
            conversation_id="conv-a2a",
            message="status check",
            authority=A2AAuthorityContext(
                subject_user_id=owner_id,
                tenant_id="tenant",
                task_id="task",
                caller_kind="first_party",
                invocation_capabilities=("cap.one.invoke",),
                information_grant_refs=("grant-ref-1",),
                encrypted_export_refs=("export-ref-1",),
                action_capabilities=("cap.connections.manage",),
                confirmation_receipt="receipt-1",
            ),
        )
        with dispatch_mod.bind_specialist_runtime(runtime):
            await dispatch_mod.dispatch("agent_location", task)
            await dispatch_mod.dispatch("agent_personal_information", task)
            await dispatch_mod.dispatch("agent_connections", task)
        await _flush_all()

        a2a_events = [(r[2], r[3], r[4]) for r in recorded]
        assert a2a_events == [
            ("agent:agent_location", "started", "execution_observed"),
            ("agent:agent_location", "returned", "execution_observed"),
            ("agent:agent_personal_information", "started", "execution_observed"),
            ("agent:agent_personal_information", "returned", "execution_observed"),
            ("agent:agent_connections", "started", "execution_observed"),
            ("agent:agent_connections", "returned", "execution_observed"),
        ]
    finally:
        dispatch_mod._REGISTRY.clear()
        dispatch_mod._REGISTRY.update(previous)

    # 4. Real build_nav_agent() (name="nav") through run_specialist_adk_turn -> EXACT 1 pair (no drop!).
    recorded.clear()
    nav_agent = build_nav_agent(model=fake_llm)
    assert nav_agent.name == "nav"
    await adk_turn.run_specialist_adk_turn(
        agent=nav_agent,
        app_name="nav",
        user_id=owner_id,
        consent_token=consent_token,
        message="review consents",
    )
    await _flush_all()
    assert [(r[2], r[3], r[4]) for r in recorded] == [
        ("agent:agent_nav", "started", "execution_observed"),
        ("agent:agent_nav", "returned", "execution_observed"),
    ]


@pytest.mark.asyncio
async def test_observe_execution_span_non_blocking_cancellation_errors_and_subagent_touch(
    monkeypatch,
):
    from hushh_mcp.services import subagent_discovery_email_service as touch_mod

    # Shared bounded semaphore between ProductActivityPlugin and observe_execution_span.
    assert sdk._capacity is sink.OBSERVE_CAPACITY

    monkeypatch.setenv("ONE_PLG_WELCOME_EMAIL_SECRET", "s" * 40)
    monkeypatch.setattr(sink, "enabled_for", lambda uid: uid == "owner-1")
    monkeypatch.setattr(
        sink,
        "admission",
        lambda _uid: {"generation": "12345678-1234-1234-1234-123456789012"},
    )
    recorded: list[tuple] = []
    touches: list[tuple[str, str]] = []

    async def _fake_touch(uid: str, action_id: str) -> None:
        touches.append((uid, action_id))

    monkeypatch.setattr(touch_mod, "record_subagent_touch", _fake_touch)

    # 1. Non-blocking hot path: slow observe() (0.2s) must not block the request body.
    def _slow_observe(*args):
        time.sleep(0.2)
        recorded.append(args)
        return True

    monkeypatch.setattr(sink, "observe", _slow_observe)
    t0 = time.perf_counter()
    async with sink.observe_execution_span("owner-1", "agent:agent_email", "op-nonblocking"):
        pass
    elapsed = time.perf_counter() - t0
    assert elapsed < 0.15, f"observe_execution_span blocked hot path for {elapsed:.3f}s"
    await sink.flush_span_tasks(timeout=1.0)
    assert {(row[2], row[3], row[5]) for row in recorded} == {
        ("agent:agent_email", "started", "op-nonblocking"),
        ("agent:agent_email", "returned", "op-nonblocking"),
    }
    assert touches == [("owner-1", "agent:agent_email")]

    # 2. Fast observe() for blocked, failed, cancelled, and disabled cases.
    recorded.clear()
    touches.clear()
    monkeypatch.setattr(sink, "observe", lambda *args: recorded.append(args) or True)

    with pytest.raises(PermissionError):
        async with sink.observe_execution_span("owner-1", "agent:agent_email", "op-perm"):
            raise PermissionError("consent required")

    with pytest.raises(ChatHistoryUpdatingError):
        async with sink.observe_execution_span(
            "owner-1",
            "agent:agent_email",
            "op-chat-key",
            blocked_exceptions=(PermissionError, ChatHistoryUpdatingError),
        ):
            raise ChatHistoryUpdatingError("history updating")

    with pytest.raises(RuntimeError):
        async with sink.observe_execution_span("owner-1", "agent:agent_email", "op-fail"):
            raise RuntimeError("boom")

    # Cancellation records "cancelled" and does not touch discovery emails.
    entered = asyncio.Event()

    async def _cancellable_span() -> None:
        async with sink.observe_execution_span("owner-1", "agent:agent_email", "op-cancel"):
            entered.set()
            await asyncio.sleep(10)

    cancel_task = asyncio.create_task(_cancellable_span())
    await entered.wait()
    cancel_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await cancel_task

    # Disabled user emits nothing and triggers no touch.
    async with sink.observe_execution_span("other-user", "agent:agent_email", "op-ignored"):
        pass

    await sink.flush_span_tasks()
    assert {(row[2], row[3], row[4], row[5]) for row in recorded} == {
        ("agent:agent_email", "started", "execution_observed", "op-perm"),
        ("agent:agent_email", "blocked", "execution_observed", "op-perm"),
        ("agent:agent_email", "started", "execution_observed", "op-chat-key"),
        ("agent:agent_email", "blocked", "execution_observed", "op-chat-key"),
        ("agent:agent_email", "started", "execution_observed", "op-fail"),
        ("agent:agent_email", "failed", "execution_observed", "op-fail"),
        ("agent:agent_email", "started", "execution_observed", "op-cancel"),
        ("agent:agent_email", "cancelled", "execution_observed", "op-cancel"),
    }
    # Discovery email touch must NEVER fire on blocked, failed, cancelled, or disabled turns.
    assert touches == []

    # 3. observe() raising mid-span AND record_subagent_touch() raising never break caller.
    monkeypatch.setattr(
        sink, "observe", lambda *_args: (_ for _ in ()).throw(RuntimeError("sink error"))
    )

    async def _failing_touch(_uid: str, _action_id: str) -> None:
        raise RuntimeError("discovery email db down")

    monkeypatch.setattr(touch_mod, "record_subagent_touch", _failing_touch)
    ran = False
    async with sink.observe_execution_span("owner-1", "agent:agent_email", "op-resilient"):
        ran = True
    await sink.flush_span_tasks()
    assert ran is True


@pytest.mark.asyncio
async def test_observe_execution_span_never_breaks_caller_when_admission_fails(monkeypatch):
    monkeypatch.setattr(sink, "enabled_for", lambda _uid: True)
    monkeypatch.setattr(
        sink, "admission", lambda _uid: (_ for _ in ()).throw(RuntimeError("db down"))
    )

    ran = False
    async with sink.observe_execution_span("owner-1", "agent:agent_email"):
        ran = True
    await sink.flush_span_tasks()
    assert ran is True


@pytest.mark.asyncio
async def test_adk_bridge_dispatch_only_wraps_non_adk_specialists_and_verifies_unbound_authority(
    monkeypatch,
):
    assert dispatch_mod._BRIDGE_OBSERVED_SPECIALISTS == frozenset(
        {"agent_email", "agent_documents"}
    )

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

    async def updating_handler(_task: A2ATask, _service=None) -> SpecialistTurnResult:
        raise ChatHistoryUpdatingError("chat history is migrating")

    try:
        for agent_id in (
            "agent_email",
            "agent_documents",
            "agent_location",
            "agent_personal_information",
            "agent_connections",
            "agent_nav",
            "agent_connected_systems",
        ):
            dispatch_mod.register_specialist(agent_id, ok_handler, service_handler=ok_handler)

        valid_token = issue_token(
            user_id="owner-1",
            agent_id="agent_one",
            scope=ConsentScope.VAULT_OWNER,
        ).token

        runtime = dispatch_mod.SpecialistRuntime(
            "owner-1", AsyncMock(), AsyncMock(return_value=object())
        )
        task = A2ATask(
            user_id="owner-1",
            consent_token=valid_token,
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
            await dispatch_mod.dispatch("agent_documents", task)
            await dispatch_mod.dispatch("agent_location", task)
            await dispatch_mod.dispatch("agent_personal_information", task)
            await dispatch_mod.dispatch("agent_connections", task)
            await dispatch_mod.dispatch("agent_nav", task)
            await dispatch_mod.dispatch("agent_connected_systems", task)

        await sink.flush_span_tasks()
        assert {(row[2], row[3]) for row in recorded} == {
            ("agent:agent_email", "started"),
            ("agent:agent_email", "returned"),
            ("agent:agent_documents", "started"),
            ("agent:agent_documents", "returned"),
        }
        assert len(recorded) == 4

        # ChatHistoryUpdatingError (RuntimeError subclass) must record "blocked", not "failed".
        recorded.clear()
        dispatch_mod.register_specialist(
            "agent_email", updating_handler, service_handler=updating_handler
        )
        with dispatch_mod.bind_specialist_runtime(runtime):
            with pytest.raises(ChatHistoryUpdatingError):
                await dispatch_mod.dispatch("agent_email", task)
        await sink.flush_span_tasks()
        assert {(row[2], row[3]) for row in recorded} == {
            ("agent:agent_email", "started"),
            ("agent:agent_email", "blocked"),
        }

        # Unbound (runtime is None): spoofed/invalid consent_token must NOT emit telemetry.
        recorded.clear()
        dispatch_mod.register_specialist("agent_email", ok_handler, service_handler=ok_handler)
        spoofed_task = A2ATask(
            user_id="owner-1",
            consent_token="forged-invalid-token",  # noqa: S106
            conversation_id="c1",
            message="hi",
        )
        await dispatch_mod.dispatch("agent_email", spoofed_task)
        await sink.flush_span_tasks()
        assert recorded == []

        # Unbound (runtime is None) with a verified owner token emits telemetry cleanly.
        verified_unbound_task = A2ATask(
            user_id="owner-1",
            consent_token=valid_token,
            conversation_id="c1",
            message="hi",
        )
        await dispatch_mod.dispatch("agent_email", verified_unbound_task)
        await sink.flush_span_tasks()
        assert {(row[2], row[3]) for row in recorded} == {
            ("agent:agent_email", "started"),
            ("agent:agent_email", "returned"),
        }
    finally:
        dispatch_mod._REGISTRY.clear()
        dispatch_mod._REGISTRY.update(previous)


@pytest.mark.asyncio
async def test_specialist_chat_routes_scope_spans_only_to_non_adk_paths(monkeypatch):
    _stub_win32_fcntl(monkeypatch)
    from api.routes.one import email_chat, information_chat, location_chat

    recorded: list[tuple] = []
    monkeypatch.setattr(sink, "enabled_for", lambda _uid: True)
    monkeypatch.setattr(
        sink,
        "admission",
        lambda _uid: {"generation": "12345678-1234-1234-1234-123456789012"},
    )
    monkeypatch.setattr(sink, "observe", lambda *args: recorded.append(args) or True)

    ok_non_adk_email = SimpleNamespace(
        _use_adk=False,
        handle_turn=AsyncMock(
            return_value={
                "conversationId": "c1",
                "response": "ok",
                "isComplete": True,
                "stateChanged": False,
            }
        ),
    )
    ok_adk_email = SimpleNamespace(
        _use_adk=True,
        handle_turn=AsyncMock(
            return_value={
                "conversationId": "c1",
                "response": "ok",
                "isComplete": True,
                "stateChanged": False,
            }
        ),
    )
    blocked_service = SimpleNamespace(
        handle_turn=AsyncMock(side_effect=ChatKeyUnavailableError("unlock vault"))
    )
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

    token = {"user_id": "owner-1", "token": "synthetic"}

    # Non-ADK email route emits started + returned.
    monkeypatch.setattr(email_chat, "_service", lambda: ok_non_adk_email)
    await email_chat.email_chat(email_chat.EmailChatRequest(message="check mail"), token_data=token)

    # ADK-backed email service skips route span to prevent 2x double-counting.
    monkeypatch.setattr(email_chat, "_service", lambda: ok_adk_email)
    await email_chat.email_chat(email_chat.EmailChatRequest(message="check mail"), token_data=token)

    # Location deterministic actionResult branch (bypasses ADK) emits span & records chat-key block.
    monkeypatch.setattr(location_chat, "_service", lambda: blocked_service)
    with pytest.raises(ChatKeyUnavailableError):
        await location_chat.location_chat(
            location_chat.LocationChatRequest(
                actionResult=location_chat.ActionResultModel(
                    id="act-1", type="share_location", status="confirmed"
                )
            ),
            token_data=token,
        )

    # Normal Location & Information message turns do NOT emit route-level spans (handled by ADK plugin).
    monkeypatch.setattr(location_chat, "_service", lambda: ok_service)
    await location_chat.location_chat(
        location_chat.LocationChatRequest(message="where am i"), token_data=token
    )
    monkeypatch.setattr(information_chat, "_service", lambda: ok_service)
    await information_chat.information_chat(
        information_chat.InformationChatRequest(message="what is in my memory"), token_data=token
    )

    await sink.flush_span_tasks()
    assert {(row[2], row[3], row[4]) for row in recorded} == {
        ("agent:agent_email", "started", "execution_observed"),
        ("agent:agent_email", "returned", "execution_observed"),
        ("agent:agent_location", "started", "execution_observed"),
        ("agent:agent_location", "blocked", "execution_observed"),
    }
    assert len(recorded) == 4
