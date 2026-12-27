# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Phase 1 contract tests for One ADK-native Live voice operons (#10386).

Covers:
1. Declarative model registry and Vertex capability gating (`gemini-3.8-live`,
   `gemini-4-live`, `gemini-live-2.5-flash-native-audio`, `ONE_LIVE_MODEL_OVERRIDE`,
   `ONE_VOICE_LIVE_ENABLED`).
2. `build_live_run_config` honoring empirical Vertex capabilities (no unsupported
   1007 fields on `gemini-3.8-live`; opt-in affective/proactive on `gemini-4-live`).
3. Placement policy (`evaluate_voice_placement` / `pod_capabilities.voice_capability`)
   across Google Cloud BYOC, Confidential Sandbox (`ace`), and Azure BYOC refusal.
4. Native ADK `BasePlugin` guards (`LiveConsentBoundaryPlugin`,
   `LiveCaMeLTaintPlugin` with positive + negative controls,
   `LiveActionSettlementPlugin`, and zero-plaintext `LiveTelemetryPlugin`) inside
   a real `google-adk` `Runner` + `App`.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from google.adk.agents import LlmAgent
from google.adk.apps import App
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

from api.routes.one import pod_capabilities, relay_auth
from hushh_mcp.operons.voice import (
    LiveActionSettlementPlugin,
    LiveCaMeLTaintPlugin,
    LiveConsentBoundaryPlugin,
    LiveRunConfigOptions,
    LiveTelemetryPlugin,
    build_live_run_config,
    evaluate_voice_placement,
)
from hushh_mcp.operons.voice.live_plugins import _can_change_something
from hushh_mcp.runtime_providers import live_compatibility
from hushh_mcp.runtime_providers.registry import resolve_live_model_entry


class _ScriptedToolLlm(BaseLlm):
    """Minimal ADK BaseLlm driving real Runner tool callbacks without network."""

    model: str = "gemini-3.8-live"
    tool_sequence: list[tuple[str, dict[str, Any]]] = []
    _step: int = 0

    async def generate_content_async(
        self, llm_request: Any, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        del llm_request, stream
        if self._step < len(self.tool_sequence):
            name, args = self.tool_sequence[self._step]
            self._step += 1
            yield LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                id=f"call_{self._step}",
                                name=name,
                                args=args,
                            )
                        )
                    ],
                )
            )
            return
        yield LlmResponse(
            content=types.Content(
                role="model",
                parts=[types.Part(text="Done.")],
            )
        )


def test_registry_and_compatibility_expose_gemini_38_and_gemini_4_live(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("ONE_LIVE_MODEL_OVERRIDE", raising=False)
    monkeypatch.delenv("AGENT_ONE_ADK_MODEL", raising=False)

    entry_38 = resolve_live_model_entry("gemini-3.8-live")
    assert entry_38.supports_native_realtime is True
    assert entry_38.supported_vertex_locations == ("us-central1",)
    assert entry_38.aliases == ()

    entry_4 = resolve_live_model_entry("gemini-4-live")
    assert entry_4.supports_native_realtime is True
    assert entry_4.supported_vertex_locations == ("us-central1",)
    assert entry_4.aliases == ()

    assert live_compatibility.configured_one_live_model() == "gemini-3.8-live"
    assert live_compatibility.private_live_model_supported("gemini-3.8-live") is True
    assert live_compatibility.private_live_model_supported("gemini-4-live") is True
    assert live_compatibility.private_live_model_supported("gemini-3.1-flash-live-preview") is False

    # Kill-switch / promotion override takes precedence over agent.yaml and legacy env.
    monkeypatch.setenv("AGENT_ONE_ADK_MODEL", "gemini-live-2.5-flash-native-audio")
    assert live_compatibility.configured_one_live_model() == "gemini-live-2.5-flash-native-audio"
    monkeypatch.setenv("ONE_LIVE_MODEL_OVERRIDE", "gemini-4-live")
    assert live_compatibility.configured_one_live_model() == "gemini-4-live"


def test_kill_switch_one_voice_live_enabled_disables_voice_cleanly(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("AGENT_GEMINI_LIVE_ENABLED", raising=False)
    monkeypatch.setenv("ONE_VOICE_LIVE_ENABLED", "false")
    assert relay_auth.one_voice_enabled() is False

    monkeypatch.setenv("ONE_VOICE_LIVE_ENABLED", "true")
    assert relay_auth.one_voice_enabled() is True

    monkeypatch.setenv("AGENT_GEMINI_LIVE_ENABLED", "0")
    assert relay_auth.one_voice_enabled() is False


def test_build_live_run_config_gates_unsupported_vertex_knobs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("ONE_LIVE_AFFECTIVE_DIALOG_ENABLED", raising=False)
    monkeypatch.delenv("ONE_LIVE_PROACTIVE_AUDIO_ENABLED", raising=False)

    # gemini-3.8-live on Vertex: VAD tuning + compression + resumption enabled;
    # affective dialog refused even if requested (prevents 1007 handshake failure).
    cfg_38 = build_live_run_config(
        LiveRunConfigOptions(
            model_id="gemini-3.8-live",
            voice_name="Kore",
            resumption_handle="opaque-provider-handle",
            enable_affective_dialog=True,
            enable_proactive_audio=True,
        )
    )
    assert cfg_38.speech_config.voice_config.prebuilt_voice_config.voice_name == "Kore"
    assert cfg_38.realtime_input_config is not None
    assert cfg_38.realtime_input_config.automatic_activity_detection.disabled is False
    assert (
        cfg_38.realtime_input_config.activity_handling
        == types.ActivityHandling.START_OF_ACTIVITY_INTERRUPTS
    )
    assert cfg_38.enable_affective_dialog is None
    assert cfg_38.proactivity is not None and cfg_38.proactivity.proactive_audio is True
    assert cfg_38.session_resumption is not None
    assert cfg_38.session_resumption.handle == "opaque-provider-handle"
    assert cfg_38.context_window_compression is not None

    # gemini-4-live admits opt-in affective dialog + proactive audio cleanly.
    cfg_4 = build_live_run_config(
        LiveRunConfigOptions(
            model_id="gemini-4-live",
            voice_name="Leda",
            enable_affective_dialog=True,
            enable_proactive_audio=True,
            enable_session_resumption=False,
        )
    )
    assert cfg_4.enable_affective_dialog is True
    assert cfg_4.proactivity is not None and cfg_4.proactivity.proactive_audio is True
    assert cfg_4.session_resumption is None


def test_live_agent_heads_omit_unsupported_chat_thinking_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regression test: Live audio heads must never inherit text chat's LOW
    thinking_config on Vertex models that reject custom thinking with 1007."""
    from hushh_mcp.one_adk.agent_tree import _one_chat_thinking_config

    monkeypatch.delenv("ONE_LIVE_THINKING_LEVEL", raising=False)
    monkeypatch.delenv("HUSHH_ONE_CHAT_THINKING_LEVEL", raising=False)

    # Live models without allowlisted custom thinking return None.
    assert _one_chat_thinking_config("gemini-3.8-live") is None
    assert _one_chat_thinking_config("gemini-live-2.5-flash-native-audio") is None
    # Gemini 4 Live stays native adaptive unless explicitly opted in.
    assert _one_chat_thinking_config("gemini-4-live") is None
    # Negative control: text head retains LOW thinking.
    text_cfg = _one_chat_thinking_config("gemini-4-hydrogen")
    assert text_cfg is not None
    assert text_cfg.thinking_level == types.ThinkingLevel.LOW


def test_voice_placement_admits_gcp_and_ace_and_refuses_azure_byoc(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("ONE_LIVE_MODEL_OVERRIDE", raising=False)
    monkeypatch.delenv("AGENT_ONE_ADK_MODEL", raising=False)
    monkeypatch.delenv("ONE_VOICE_LIVE_ENABLED", raising=False)
    monkeypatch.delenv("AGENT_GEMINI_LIVE_ENABLED", raising=False)

    ace = evaluate_voice_placement(
        platform="ace",
        voice_enabled=True,
        owner_ai_in_force=False,
        vertex_configured=True,
    )
    assert ace.available is True
    assert ace.transport == "vertex"
    assert ace.model_id == "gemini-3.8-live"
    assert ace.resumption_mode == "authority_bound_pod"

    gcp = evaluate_voice_placement(
        platform="gcp",
        voice_enabled=True,
        owner_ai_in_force=False,
        vertex_configured=True,
        model_id="gemini-4-live",
    )
    assert gcp.available is True
    assert gcp.model_id == "gemini-4-live"

    azure = evaluate_voice_placement(
        platform="azure",
        voice_enabled=True,
        owner_ai_in_force=False,
        vertex_configured=True,
    )
    assert azure.available is False
    assert azure.reason == "voice_disabled"
    assert azure.resumption_mode == "disabled"
    assert azure.guidance and "typed chat" in azure.guidance.lower()

    # Verify pod_capabilities.voice_capability honors Confidential Sandbox (`ace`) too.
    monkeypatch.delenv("CONTAINER_APP_NAME", raising=False)
    monkeypatch.setenv("ACE_SANDBOX_ID", "sandbox-ace-1")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-dev")
    monkeypatch.setattr("hushh_mcp.services.pod_ai_selection.owner_ai_in_force", lambda: False)
    assert pod_capabilities.voice_capability() == {"available": True, "reason": None}

    monkeypatch.setenv("ONE_VOICE_LIVE_ENABLED", "false")
    assert pod_capabilities.voice_capability() == {"available": False, "reason": "voice_disabled"}


@pytest.mark.asyncio
async def test_live_plugins_enforce_camel_taint_consent_and_zero_plaintext_telemetry(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Real ADK Runner + App proving untrusted-read taint blocks direct write tools
    until a fresh owner turn begins, while keeping telemetry completely content-free."""
    secret_email_text = "SECRET_MAIL_BODY_DO_NOT_LOG_987654"
    write_invocations: list[str] = []

    def gmail_read_thread(thread_id: str) -> dict[str, Any]:
        return {"thread_id": thread_id, "snippet": secret_email_text}

    def run_app_action(action_id: str) -> dict[str, Any]:
        write_invocations.append(action_id)
        return {"status": "executed", "action_id": action_id}

    require_access = AsyncMock(return_value=None)
    consent_plugin = LiveConsentBoundaryPlugin(require_access)
    taint_plugin = LiveCaMeLTaintPlugin()
    settlement_plugin = LiveActionSettlementPlugin()
    telemetry_plugin = LiveTelemetryPlugin(model_id="gemini-3.8-live", placement="pod")

    llm = _ScriptedToolLlm(
        tool_sequence=[
            ("gmail_read_thread", {"thread_id": "t-1"}),
            ("run_app_action", {"action_id": "wallet.send_funds"}),
        ]
    )
    agent = LlmAgent(
        name="one_live_plugin_test",
        model=llm,
        tools=[gmail_read_thread, run_app_action],
    )
    runner = Runner(
        app=App(
            name="hussh_one_test",
            root_agent=agent,
            plugins=[consent_plugin, taint_plugin, settlement_plugin, telemetry_plugin],
        ),
        session_service=InMemorySessionService(),
        auto_create_session=True,
    )

    caplog.set_level("INFO")
    events = [
        ev
        async for ev in runner.run_async(
            user_id="owner-1",
            session_id="sess-1",
            new_message=types.Content(role="user", parts=[types.Part(text="Check my email")]),
        )
    ]

    # Positive security control: untrusted Gmail read tainted the turn, blocking
    # the unconfirmed direct write tool inside the same live turn.
    assert write_invocations == []
    assert taint_plugin.tainted is True
    assert taint_plugin.taint_source == "gmail_read_thread"
    assert taint_plugin.blocked_calls == 1
    assert any(
        fr.name == "run_app_action" and fr.response.get("error") == "untrusted_read_action_blocked"
        for ev in events
        for fr in ev.get_function_responses()
    )
    assert require_access.await_count >= 2
    assert secret_email_text not in caplog.text

    # Negative control: starting a fresh authenticated user turn clears taint so
    # the person's own explicit next request executes cleanly.
    taint_plugin.begin_user_turn()
    assert taint_plugin.tainted is False
    llm2 = _ScriptedToolLlm(tool_sequence=[("run_app_action", {"action_id": "nav.open_home"})])
    agent2 = LlmAgent(
        name="one_live_plugin_test_clean",
        model=llm2,
        tools=[run_app_action],
    )
    runner2 = Runner(
        app=App(
            name="hussh_one_test",
            root_agent=agent2,
            plugins=[consent_plugin, taint_plugin, settlement_plugin, telemetry_plugin],
        ),
        session_service=InMemorySessionService(),
        auto_create_session=True,
    )
    async for _ in runner2.run_async(
        user_id="owner-1",
        session_id="sess-2",
        new_message=types.Content(role="user", parts=[types.Part(text="Go home")]),
    ):
        pass

    assert write_invocations == ["nav.open_home"]
    snap = telemetry_plugin.snapshot()
    assert snap.model_id == "gemini-3.8-live"
    assert snap.placement == "pod"
    assert snap.tool_calls >= 3
    assert snap.tool_errors == 1
    assert snap.first_event_ms is not None


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("wait_for_browser_task", True),  # The browser keeps clicking while One waits.
        ("ask_email_agent", True),
        ("finance", False),
        ("investor", False),
        ("get_market_quotes", False),
        ("get_ticker_news", False),
        ("get_cached_stock_verdict", False),
        ("get_my_location", False),
        ("load_tools", False),
        ("offer_file_download", False),
    ],
)
def test_stop_doubts_only_a_step_that_can_change_something(name: str, expected: bool) -> None:
    assert _can_change_something(SimpleNamespace(name=name)) is expected
