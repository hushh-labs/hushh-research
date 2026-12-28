# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for P0 ADK loop guards, scheduled telemetry, /pod/tick wake budget, and Core Files telemetry."""

from __future__ import annotations

import logging
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from google.adk.telemetry.context import ContentCapturingMode
from opentelemetry import context as otel_context
from opentelemetry.instrumentation.utils import _SUPPRESS_INSTRUMENTATION_KEY

from hushh_mcp.one_adk.state_keys import STATE_SINGLE_MEMORY, STATE_USER_ID
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_config import PodConfig, apply_changes


def _exhaust_calls(config, expected):
    from google.adk.agents.invocation_context import InvocationContext
    from google.adk.sessions import InMemorySessionService, Session

    invocation = InvocationContext(
        invocation_id="turn",
        session_service=InMemorySessionService(),
        session=Session(id="thread", app_name="hussh_one", user_id="owner"),
        run_config=config,
    )
    try:
        for _ in range(expected):
            invocation.increment_llm_call_count()
    except Exception as error:
        pytest.fail(f"ADK stopped before {expected} calls: {type(error).__name__}")
    invocation.increment_llm_call_count()
    pytest.fail("ADK allowed an extra model call")


@pytest.mark.asyncio
@pytest.mark.parametrize(("provider", "limit"), [("puppy", 16), ("gemini", 32)])
async def test_native_call_limit_ends_with_a_safe_terminal_frame(provider, limit):
    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
    from hushh_mcp.one_adk.native_pod_chat import native_turn_run_config

    config = native_turn_run_config(SimpleNamespace(run_id="run", decision=None), provider=provider)

    async def source():
        _exhaust_calls(config, limit)
        yield  # pragma: no cover

    frames = [
        frame
        async for frame in native_chat_frames(
            source,
            owner_id="owner",
            conversation_id="thread",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            announce_start=True,
        )
    ]
    assert frames[-1] == b'event: error\ndata: {"code":"AGENT_RUNTIME_LLM_CALL_LIMIT"}\n\n'


@pytest.mark.asyncio
@pytest.mark.parametrize("nested", [False, True])
@pytest.mark.parametrize(("provider", "limit"), [("puppy", 16), ("gemini", 32)])
async def test_native_call_limit_through_a_real_runner_names_the_limit(provider, limit, nested):
    """ADK yields its own error event before it raises, so the stream ends on the event."""
    from google.adk.agents import LlmAgent
    from google.adk.apps import App
    from google.adk.models.base_llm import BaseLlm
    from google.adk.models.llm_response import LlmResponse
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.adk.tools.agent_tool import AgentTool
    from google.genai import types

    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
    from hushh_mcp.one_adk.native_pod_chat import native_turn_run_config

    class Looping(BaseLlm):
        calls: int = 0
        tool: str = "ping"

        async def generate_content_async(self, llm_request, stream=False):
            self.calls += 1
            args = {"request": "again"} if self.tool == "child" else {}
            call = types.FunctionCall(name=self.tool, args=args)
            yield LlmResponse(
                content=types.Content(role="model", parts=[types.Part(function_call=call)])
            )

    def ping() -> dict:
        """Return a fixed value."""
        return {"ok": True}

    inner = Looping(model="synthetic-inner")
    outer = Looping(model="synthetic", tool="child" if nested else "ping")
    child = LlmAgent(name="child", model=inner, tools=[ping])
    root = LlmAgent(name="one", model=outer, tools=[AgentTool(child)] if nested else [ping])
    sessions = InMemorySessionService()
    await sessions.create_session(app_name="limit", user_id="owner", session_id="thread")
    runner = Runner(app=App(name="limit", root_agent=root), session_service=sessions)
    config = native_turn_run_config(SimpleNamespace(run_id="run", decision=None), provider=provider)

    async def source():
        async for event in runner.run_async(
            user_id="owner",
            session_id="thread",
            new_message=types.Content(role="user", parts=[types.Part(text="hi")]),
            run_config=config,
        ):
            yield event

    frames = [
        frame
        async for frame in native_chat_frames(
            source,
            owner_id="owner",
            conversation_id="thread",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            announce_start=True,
        )
    ]
    assert frames[-1] == b'event: error\ndata: {"code":"AGENT_RUNTIME_LLM_CALL_LIMIT"}\n\n'
    assert (inner.calls if nested else outer.calls) == limit


def test_native_turn_run_config_bounds_llm_calls_and_enforces_private_telemetry(monkeypatch):
    from hushh_mcp.one_adk.native_pod_chat import (
        NATIVE_CHAT_MAX_LLM_CALLS,
        PUPPY_CHAT_MAX_LLM_CALLS,
        native_turn_run_config,
    )

    remote = native_turn_run_config(
        SimpleNamespace(run_id="run-1", decision=None, state={}), provider="gemini"
    )
    assert remote.max_llm_calls == NATIVE_CHAT_MAX_LLM_CALLS == 32
    assert remote.telemetry is not None
    assert remote.telemetry.resolved_content_capturing_mode == ContentCapturingMode.NO_CONTENT

    puppy = native_turn_run_config(
        SimpleNamespace(run_id="run-2", decision=None, state={}), provider="puppy"
    )
    assert puppy.max_llm_calls == PUPPY_CHAT_MAX_LLM_CALLS == 16
    assert puppy.telemetry is not None
    assert puppy.telemetry.resolved_content_capturing_mode == ContentCapturingMode.NO_CONTENT

    monkeypatch.setenv("ADK_TELEMETRY_IGNORE_RUN_CONFIG", "true")
    monkeypatch.setenv("ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS", "true")
    with pytest.raises(ValueError, match="telemetry must be disabled"):
        native_turn_run_config(SimpleNamespace(run_id="run-3", decision=None, state={}))


@pytest.mark.asyncio
async def test_memory_review_enforces_max_llm_calls_private_telemetry_and_suppressed_spans(
    monkeypatch,
):
    from google.adk.runners import Runner

    from hushh_mcp.one_adk import memory_review

    captured: dict[str, object] = {}

    async def fake_run_async(self, *, user_id, session_id, new_message, run_config=None, **kwargs):
        captured["max_llm_calls"] = getattr(run_config, "max_llm_calls", None)
        captured["telemetry"] = getattr(run_config, "telemetry", None)
        captured["suppressed"] = bool(otel_context.get_value(_SUPPRESS_INSTRUMENTATION_KEY))
        if False:
            yield None

    monkeypatch.setattr(Runner, "run_async", fake_run_async)

    class _FakeMemoryService:
        reviewed_through_seq = 0

        async def unreviewed(self, limit: int):
            return [{"seq": 1, "author": "user", "text": "I prefer tea.", "receipt": False}]

        async def fact_index(self, *, limit: int = 40):
            return []

        async def record_review_checkpoint(self, **kwargs):
            return 1

    result = await memory_review.run_memory_review(
        memory_service=_FakeMemoryService(),
        model="gemini-helium",
        reason="close",
        runtime_provider="gemini",
        runtime_model="gemini-helium",
        budget_seconds=5.0,
        max_records=10,
        session_owner_id="owner-review-1",
    )
    assert result.outcome == "nothing_to_save"
    assert captured["max_llm_calls"] == 8
    assert captured["suppressed"] is True
    telemetry = captured["telemetry"]
    assert telemetry is not None
    assert telemetry.resolved_content_capturing_mode == ContentCapturingMode.NO_CONTENT


@pytest.mark.asyncio
async def test_text_runtime_bounds_puppy_and_remote_llm_calls_with_private_telemetry(monkeypatch):
    from google.adk.agents import LlmAgent
    from google.adk.events import Event
    from google.adk.runners import Runner
    from google.genai import types as genai_types

    from hushh_mcp.one_adk import text_runtime
    from hushh_mcp.services.agent_chat_service import AgentChatService, AgentRuntimeProviderError

    seen_configs: list[tuple[str, int | None, object]] = []
    current_provider = ["gemini"]
    exhaust = False

    async def fake_run_async(self, *, run_config=None, **kwargs):
        if exhaust:
            _exhaust_calls(run_config, 16 if current_provider[0] == "puppy" else 32)
        seen_configs.append(
            (
                current_provider[0],
                getattr(run_config, "max_llm_calls", None),
                getattr(run_config, "telemetry", None),
            )
        )
        yield Event(
            author="one",
            invocation_id="inv-test",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part.from_text(text="Done.")],
            ),
        )

    monkeypatch.setattr(Runner, "run_async", fake_run_async)
    monkeypatch.setattr(text_runtime, "_runtime_model", lambda **kwargs: "gemini-helium")
    monkeypatch.setattr(
        text_runtime,
        "build_one_text_agent",
        lambda **kwargs: LlmAgent(name="one", model="gemini-helium"),
    )
    monkeypatch.setattr(text_runtime, "has_memory_document", AsyncMock(return_value=False))
    monkeypatch.setattr(text_runtime, "_resolve_pod_memory_service", lambda: None)
    monkeypatch.setattr(text_runtime, "_catch_up_memory_review", AsyncMock(return_value=None))

    service = AgentChatService(model="gemini-helium")

    async def collect(provider):
        current_provider[0] = provider
        return [
            ev
            async for ev in service.stream_one_turn(
                user_id="owner-1",
                conversation_id="conv-1",
                message="Hello",
                consent_token="tok-1",  # noqa: S106 - synthetic test fixture
                history=[],
                timezone="UTC",
                screen_context={},
                pkm_context="",
                runtime=SimpleNamespace(provider=provider, model="gemini-helium", mode="byok"),
                runtime_credential="",
                runtime_credential_transport="developer_api",
                runtime_vertex_project=None,
                runtime_vertex_location=None,
            )
        ]

    for provider in ("gemini", "puppy"):
        assert any(event.kind == "token" for event in await collect(provider))
    exhaust = True
    for provider in ("gemini", "puppy"):
        with pytest.raises(AgentRuntimeProviderError) as caught:
            await collect(provider)
        assert caught.value.error_code == "AGENT_RUNTIME_LLM_CALL_LIMIT"
        assert isinstance(caught.value.__cause__, text_runtime.OneTextCallLimitError)
        assert "step limit" in str(caught.value)

    assert [(p, cap) for p, cap, _ in seen_configs] == [("gemini", 32), ("puppy", 16)]
    for _, _, telemetry in seen_configs:
        assert telemetry is not None
        assert telemetry.resolved_content_capturing_mode == ContentCapturingMode.NO_CONTENT


@pytest.mark.asyncio
async def test_scheduled_one_segment_attaches_tool_outcome_telemetry_plugin(monkeypatch, tmp_path):
    from contextlib import AsyncExitStack

    from google.adk.agents import LlmAgent

    from hushh_mcp.one_adk import scheduled_one_execution as sched_exec
    from hushh_mcp.one_adk.agui_turn_timing import ToolOutcomeTelemetryPlugin
    from hushh_mcp.services.pod_scheduled_checkpoint import ScheduledModelBinding

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"p" * 32, owner_id="pod-sched-1")
    fake_binding = ScheduledModelBinding(
        provider="gemini",
        model="gemini-helium",
        runtime_mode="byok",
        selection_revision=1,
        destination={"transport": "developer_api"},
    )
    fake_resolved = SimpleNamespace(
        binding=fake_binding,
        build=lambda: "gemini-helium",
        specialist_runtime=lambda *a, **kw: SimpleNamespace(aclose=None),
    )
    fake_capability = SimpleNamespace(
        grants=SimpleNamespace(
            owner_id="owner-sched-1",
            authority=SimpleNamespace(hushh_id="pod-sched-1", environment="dev"),
            invocation=lambda lease: SimpleNamespace(
                owner_id="owner-sched-1",
                pod_id="pod-sched-1",
                owner_read_admission=AsyncMock(),
            ),
        ),
        model_for=AsyncMock(return_value=fake_resolved),
    )
    fake_lease = SimpleNamespace(
        journal=SimpleNamespace(log=log, clock=lambda: 1000.0),
        claimed={
            "id": "schedule_" + "a" * 32,
            "owner_id": "owner-sched-1",
            "pod_id": "pod-sched-1",
            "incarnation": "inc-1",
            "capability": "agent_one.execute_task.v1",
            "terms": {"goal": "Check status", "model_binding": fake_binding.model_dump()},
            "grant": {"subject_id": "sub-1", "version": 1, "scopes": ["pod.act", "pkm.read"]},
            "authorization_expires_at": 9999999999,
            "request_fingerprint": "f" * 64,
            "delivery_revision": 1,
            "last_run": {"id": "occ1234", "deadline_at": 2000},
        },
        check=AsyncMock(),
        last_telemetry={},
    )
    segment = sched_exec._Segment(fake_capability, fake_lease)
    monkeypatch.setattr(segment, "check", AsyncMock())
    monkeypatch.setattr(segment, "_memory_document", AsyncMock(return_value=None))
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_custody_mcp.custody_configurations", AsyncMock(return_value=[])
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_custody_mcp.custody_configuration_admissions", lambda _: {}
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_memory_service.resolve_pod_memory_service", lambda: None
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.wiki_recall_tools.optional_pod_wiki_library", lambda: None
    )
    monkeypatch.setattr(
        sched_exec,
        "build_scheduled_one_agent",
        lambda **kwargs: LlmAgent(name="one", model="gemini-helium"),
    )

    async with AsyncExitStack() as stack:
        runner = await segment.build(stack)
        plugin_types = [type(plugin) for plugin in runner.app.plugins]
        assert ToolOutcomeTelemetryPlugin in plugin_types
        assert segment._resolved_provider == "gemini"
        assert segment._resolved_model == "gemini-helium"


@pytest.mark.asyncio
async def test_product_activity_plugin_admits_verified_scheduled_owner_and_blocks_spoof(
    monkeypatch,
):
    from hushh_mcp.hushh_adk import product_activity as sdk
    from hushh_mcp.one_adk.request_secrets import consume_request_secret
    from hushh_mcp.services import pod_scheduled_authority as auth_mod
    from hushh_mcp.services import product_activity as sink

    assert sink.normalize_execution_surface("scheduled_task") == "scheduled_task"
    assert sink.normalize_execution_surface("scheduled_goal") == "scheduled_task"

    monkeypatch.setattr(sink, "enabled_for", lambda uid: uid == "owner-sched")
    monkeypatch.setattr(
        sink, "admission", lambda uid: {"generation": "00000000-0000-0000-0000-000000000001"}
    )
    recorded: list[tuple[tuple, dict]] = []
    monkeypatch.setattr(
        sink, "observe", lambda *args, **kwargs: recorded.append((args, kwargs)) or True
    )

    fake_journal = SimpleNamespace(
        access=SimpleNamespace(owner_id="owner-sched", pod_id="pod-1"),
        clock=lambda: 1000.0,
    )
    fake_lease = SimpleNamespace(
        journal=fake_journal,
        claimed={"last_run": {"id": "occ123", "deadline_at": 2000}},
    )
    fake_grants = SimpleNamespace(
        owner_id="owner-sched",
        authority=SimpleNamespace(hushh_id="pod-1"),
    )
    invocation = auth_mod.ScheduledInvocationAuthority(fake_grants, fake_lease)

    # Negative control: spoofed scheduled_task state outside an active bound invocation is rejected.
    spoof_ctx = SimpleNamespace(
        user_id="owner-sched",
        invocation_id="scheduled_occ123",
        agent_name="one",
        state={
            "hussh:user_id": "owner-sched",
            "hussh:conversation_id": "scheduled_occ123",
            "temp:one_execution_surface": "scheduled_task",
            "hussh:consent_token": "fake-ref",
        },
    )
    assert sdk._owner(spoof_ctx) is None

    plugin = sdk.ProductActivityPlugin("agent_one")
    with invocation.bind() as ref:
        try:
            state = {
                "hussh:user_id": "owner-sched",
                "hussh:conversation_id": "scheduled_occ123",
                "temp:one_execution_surface": "scheduled_task",
                "hussh:consent_token": ref,
            }
            inv_ctx = SimpleNamespace(
                user_id="owner-sched",
                invocation_id="scheduled_occ123",
                session=SimpleNamespace(state=state),
            )
            await plugin.before_run_callback(invocation_context=inv_ctx)
            tool_ctx = SimpleNamespace(
                user_id="owner-sched",
                invocation_id="scheduled_occ123",
                agent_name="one",
                function_call_id="fc-1",
                state=state,
            )
            await plugin.before_tool_callback(
                tool=SimpleNamespace(name="search_wiki"),
                tool_args={},
                tool_context=tool_ctx,
            )
            await plugin.after_tool_callback(
                tool=SimpleNamespace(name="search_wiki"),
                tool_args={},
                tool_context=tool_ctx,
                result={"status": "ok"},
            )
            await plugin.flush()
            await plugin.after_run_callback(invocation_context=inv_ctx)
        finally:
            consume_request_secret(ref)

    assert len(recorded) == 2
    assert {args[2] for args, _ in recorded} == {"tool:agent_one:search_wiki"}
    assert {args[3] for args, _ in recorded} == {"started", "returned"}
    assert all(kwargs.get("surface") == "scheduled_task" for _, kwargs in recorded)


@pytest.mark.asyncio
async def test_scheduled_runner_and_resident_delivery_emit_zero_pii_telemetry(caplog):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused
    from hushh_mcp.services.pod_scheduled_delivery import ResidentScheduledDelivery, logger
    from hushh_mcp.services.pod_scheduled_lease import ScheduledExecutionLease
    from hushh_mcp.services.pod_scheduled_runner import ScheduledTaskRunner
    from mcp_modules.log_redaction import SensitiveLogFilter

    class _FakeLease(ScheduledExecutionLease):
        def __init__(self, claimed):
            self.claimed = claimed
            self.quiescent = True
            self.settled = False
            self.last_telemetry = {
                "provider": "gemini",
                "model": "gemini-helium",
                "llm_calls_used": 3,
            }

        async def execute(self, capability, continuation=None):
            return "completed"

    claimed = {
        "id": "schedule_" + "a" * 32,
        "capability": "agent_one.execute_task.v1",
        "terms": {
            "goal": "PRIVATE_GOAL_SECRET",
            "model_binding": {"provider": "gemini", "model": "gemini-helium"},
        },
        "last_run": {"id": "b" * 32, "claim_id": "c1", "state": "running"},
    }
    journal = SimpleNamespace(
        access=SimpleNamespace(incarnation="inc-1"),
        clock=lambda: 1000.0,
        get=AsyncMock(return_value={"state": "completed"}),
    )
    runner = ScheduledTaskRunner(journal, {}, SimpleNamespace(), AsyncMock())
    runner._settle = AsyncMock(return_value={"state": "completed"})

    with caplog.at_level(logging.INFO):
        await runner._execute(claimed, object(), _FakeLease(claimed))

    segment_logs = [
        r.getMessage() for r in caplog.records if r.getMessage().startswith("pod.schedule_segment ")
    ]
    assert len(segment_logs) == 1
    assert (
        "capability=agent_one.execute_task.v1 outcome=completed provider=gemini "
        "model=gemini-helium llm_calls_used=3 elapsed_ms="
    ) in segment_logs[0]
    assert "PRIVATE_GOAL_SECRET" not in caplog.text

    # ResidentScheduledDelivery logs run outcome, refusal/failure, and rehydration failure cleanly.
    caplog.clear()
    ok_delivery = ResidentScheduledDelivery(
        clock=lambda: 100.0, runner=AsyncMock(return_value={"state": "completed"})
    )
    with caplog.at_level(logging.INFO):
        await ok_delivery._wait_and_run("schedule_" + "a" * 32, 1, "b" * 32, 90)
    assert any(
        r.getMessage() == "pod.schedule_run state=completed delivery=resident notice=False"
        for r in caplog.records
    )

    caplog.clear()
    failing_delivery = ResidentScheduledDelivery(
        clock=lambda: 100.0,
        runner=AsyncMock(side_effect=RuntimeError("PRIVATE_SECRET_FAILURE")),
    )
    with caplog.at_level(logging.WARNING):
        await failing_delivery._wait_and_run("schedule_" + "a" * 32, 1, "b" * 32, 90)
    assert any(
        r.getMessage() == "pod.schedule_resident_failed reason=RuntimeError" for r in caplog.records
    )
    assert "PRIVATE_SECRET_FAILURE" not in caplog.text

    caplog.clear()
    refused_delivery = ResidentScheduledDelivery(
        clock=lambda: 100.0,
        runner=AsyncMock(side_effect=ScheduleRefused("SCHEDULE_LOCKDOWN_PAUSED")),
    )
    # The runtime record factory can redact arguments before any handler sees them.
    # Forward the real call and apply the same filter to the standalone capture sink.
    with (
        patch.object(logger, "warning", wraps=logger.warning) as warning,
        caplog.at_level(logging.WARNING),
        caplog.filtering(SensitiveLogFilter()),
    ):
        await refused_delivery._wait_and_run("schedule_" + "a" * 32, 1, "b" * 32, 90)
    warning.assert_called_once_with(
        "pod.schedule_resident_refused code=%s", "SCHEDULE_LOCKDOWN_PAUSED"
    )
    assert "pod.schedule_resident_refused code=[REDACTED]" in caplog.text
    assert "SCHEDULE_LOCKDOWN_PAUSED" not in caplog.text

    caplog.clear()
    bad_runtime = SimpleNamespace(
        journal=SimpleNamespace(snapshot=AsyncMock(side_effect=OSError("PRIVATE_DISK_ERR")))
    )
    with caplog.at_level(logging.WARNING):
        await ok_delivery._rehydrate(bad_runtime)
    assert any(
        r.getMessage() == "pod.schedule_resident_rehydrate_failed reason=OSError"
        for r in caplog.records
    )
    assert "PRIVATE_DISK_ERR" not in caplog.text


@pytest.mark.asyncio
async def test_pod_maintenance_background_prep_does_not_burn_wake_budget_on_empty_candidates(
    monkeypatch, tmp_path: Path, caplog
):
    from api.routes.one import pod_maintenance
    from hushh_mcp.services import pod_background_prep, pod_memory_service, pod_owner_cloud

    hushh_id = "ha1_tick_budget_test"
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"z" * 32, owner_id=hushh_id)
    monkeypatch.setenv("HUSSH_ID", hushh_id)
    monkeypatch.setattr(pod_owner_cloud, "private_pod_runtime", lambda: True)
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: log)
    monkeypatch.setattr(
        pod_background_prep,
        "active_pod_config",
        lambda: apply_changes(PodConfig(), {"background_daily_wake_cap": 2}),
    )

    with caplog.at_level(logging.INFO):
        res = await pod_maintenance.background_prep_job(
            wake_payload={"wakePriority": "fast", "signals": [{"surface": "gmail"}]}
        )

    assert res["status"] == "idle"
    assert res["reason"] == "NO_CANDIDATES"
    assert any(
        r.getMessage() == "pod_background_prep outcome=no_candidates" for r in caplog.records
    )
    # Zero wake budget records appended to the sealed commit log.
    assert await log.replay() == []

    # Lockdown still reports locked_down even when candidates are absent.
    monkeypatch.setattr(
        pod_background_prep,
        "active_pod_config",
        lambda: apply_changes(PodConfig(), {"session_only_lockdown": True}),
    )
    locked = await pod_maintenance.background_prep_job(
        wake_payload={"signals": [{"surface": "gmail"}]}
    )
    assert locked["status"] == "locked_down"
    assert locked["reason"] == "SESSION_ONLY_LOCKDOWN"

    # Positive control: when a real candidate is supplied, it curates and spends 1 wake slot.
    monkeypatch.setattr(
        pod_background_prep,
        "active_pod_config",
        lambda: apply_changes(PodConfig(), {"background_daily_wake_cap": 2}),
    )
    curated = await pod_maintenance.background_prep_job(
        wake_payload={"signals": [{"surface": "calendar"}]},
        candidates=[
            {
                "surface": "calendar",
                "summary_text": "Board review tomorrow at 10am",
            }
        ],
    )
    assert curated["status"] == "completed"
    assert curated["memoryFactsCurated"] == 1
    assert curated["usedToday"] == 1


@pytest.mark.asyncio
async def test_core_files_v2_read_invalidation_telemetry_and_plg_allowlist(tmp_path: Path, caplog):
    from hushh_mcp.one_adk import agent_tree, core_files_tools
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
    from hushh_mcp.services.plg_catalog import runtime_descriptor

    core_files_tools.clear_owner_core_files_state("owner-cf-tel")
    state_starter = {
        STATE_EXECUTION_SURFACE: "typed_chat",
        STATE_USER_ID: "owner-cf-tel",
        STATE_SINGLE_MEMORY: True,
        "hussh:consent_token": "tok-1",
        "hussh:pkm_context": "<!-- PAGE: memory -->\n<!-- PAGE: soul -->\n",
    }
    state_written = {
        STATE_EXECUTION_SURFACE: "typed_chat",
        STATE_USER_ID: "owner-cf-tel",
        STATE_SINGLE_MEMORY: True,
        "hussh:consent_token": "tok-1",
        "hussh:pkm_context": "<!-- PAGE: memory -->\n- PRIVATE_OWNER_FACT\n",
    }
    with caplog.at_level(logging.INFO, logger=core_files_tools.logger.name):
        r1 = await core_files_tools.read_core_file("soul.md", SimpleNamespace(state=state_starter))
        r2 = await core_files_tools.read_core_file(
            "memory.md", SimpleNamespace(state=state_written)
        )
        assert r1["source"] == "default_template"
        assert r2["source"] == "consented_turn"

        agent_tree._INVOCATION_INSTRUCTION_CACHE["stale-key"] = "stale-value"
        log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"m" * 32, owner_id="pod-cf")
        store = core_files_tools.PodCommitLogCoreFilesStore(log)
        put_res = await store.put_override(
            "owner-cf-tel", "soul.md", "# Soul\nBe concise and direct."
        )
        assert put_res["status"] == "ok"
        assert "stale-key" not in agent_tree._INVOCATION_INSTRUCTION_CACHE

        ver = core_files_tools.invalidate_core_files_cache("owner-cf-tel", "style.md")
        assert ver == put_res["cache_version"] + 1

    msgs = [r.getMessage() for r in caplog.records if r.name == core_files_tools.logger.name]
    assert (
        "one.core_files_read file_name=soul.md source=default_template mode=single_memory" in msgs
    )
    assert (
        "one.core_files_read file_name=memory.md source=consented_turn mode=single_memory" in msgs
    )
    assert any(
        m.startswith(
            "one.core_files_invalidated file_name=soul.md trigger=put_override cache_version="
        )
        for m in msgs
    )
    assert any(
        m.startswith(
            "one.core_files_invalidated file_name=style.md trigger=invalidate cache_version="
        )
        for m in msgs
    )
    assert "PRIVATE_OWNER_FACT" not in caplog.text
    assert "owner-cf-tel" not in caplog.text

    for tool_name in (
        "read_core_file",
        "propose_core_file_edit",
        "search_wiki",
        "read_wiki_page",
        "trace_claim",
    ):
        desc = runtime_descriptor("one", tool_name)
        assert desc is not None
        assert desc["id"] == f"tool:agent_one:{tool_name}"
        assert desc["proof"] == "execution_observed"

    core_files_tools.clear_owner_core_files_state("owner-cf-tel")
