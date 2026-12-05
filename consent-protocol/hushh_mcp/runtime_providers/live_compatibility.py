# SPDX-License-Identifier: Apache-2.0
"""Declarative Gemini Live model compatibility registry.

Lives in runtime_providers (dependency-light) rather than one_adk so the
deploy-time managed-runtime verifier can read the matrix without importing
the full agent tree, whose import chain requires app security configuration
(APP_SIGNING_KEY et al.) that the verifier job does not carry.

The relay injects redacted route state and correlated action settlements after
setup, so every model here must support mid-session injection. On 2.x live
models that channel is send_client_content; on 3.x live model names google-adk
transposes the same queue.send_content calls into send_realtime_input(text=...)
(single non-partial text part), so the flag means "the relay's mid-session
injections reach the model", whichever wire channel carries them. Keep the
model differences declarative: adding a model is an explicit contract decision
plus an ADK rehearsal, never a best-effort name-prefix heuristic.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Literal


@dataclass(frozen=True)
class GeminiLiveCompatibility:
    """One relay requirements and measured capability profile for one Gemini Live model."""

    transport: Literal["vertex", "developer_api"]
    supports_mid_session_client_content: bool
    operator_enablement_required: bool
    supports_realtime_vad_tuning: bool = False
    supports_affective_dialog: bool = False
    supports_proactive_audio: bool = False
    supports_custom_thinking_config: bool = False
    supports_session_resumption: bool = True
    vertex_locations: tuple[str, ...] = ("us-central1",)


GEMINI_LIVE_COMPATIBILITY: dict[str, GeminiLiveCompatibility] = {
    # Text-only Location command transport.  This is intentionally separate
    # from the conversational/audio models below: it is connected directly
    # through google-genai with manual activity boundaries and never receives
    # route prose, function declarations, or an ADK agent tree.
    "gemini-3.5-transcribe-live-preview": GeminiLiveCompatibility(
        transport="vertex",
        supports_mid_session_client_content=False,
        operator_enablement_required=True,
        supports_session_resumption=False,
    ),
    # Flagship Gemini 4 Live target. Registered for Vertex AI native BIDI so
    # promotion is a single manifest or ONE_LIVE_MODEL_OVERRIDE switch once
    # Vertex publishes the publisher model and org policy admits it.
    "gemini-4-live": GeminiLiveCompatibility(
        transport="vertex",
        supports_mid_session_client_content=True,
        operator_enablement_required=True,
        supports_realtime_vad_tuning=True,
        supports_affective_dialog=True,
        supports_proactive_audio=True,
        supports_custom_thinking_config=True,
        supports_session_resumption=True,
        vertex_locations=("us-central1",),
    ),
    # Qualified GA Vertex AI Live model (rehearsed 2026-12-02 on us-central1
    # via google-adk 2.15 Runner.run_live + LiveRequestQueue): BIDI audio,
    # tuned automatic VAD/barge-in, proactive audio, sliding-window compression,
    # native tool calls, mid-session injection, and resumable handles all pass.
    # Affective dialog and custom thinking levels return 1007 on Vertex today
    # and therefore stay gated off here.
    "gemini-3.8-live": GeminiLiveCompatibility(
        transport="vertex",
        supports_mid_session_client_content=True,
        operator_enablement_required=False,
        supports_realtime_vad_tuning=True,
        supports_affective_dialog=False,
        supports_proactive_audio=True,
        supports_custom_thinking_config=False,
        supports_session_resumption=True,
        vertex_locations=("us-central1",),
    ),
    # Proven rollback target for lanes whose org policy has not yet allowlisted
    # gemini-3.8-live or gemini-4-live.
    "gemini-live-2.5-flash-native-audio": GeminiLiveCompatibility(
        transport="vertex",
        supports_mid_session_client_content=True,
        operator_enablement_required=False,
        supports_realtime_vad_tuning=True,
        supports_affective_dialog=False,
        supports_proactive_audio=False,
        supports_custom_thinking_config=False,
        supports_session_resumption=True,
        vertex_locations=("us-central1",),
    ),
    "gemini-2.5-flash-live-preview": GeminiLiveCompatibility(
        transport="developer_api",
        supports_mid_session_client_content=True,
        operator_enablement_required=True,
        vertex_locations=(),
    ),
    # Legacy Developer API live preview retained for BYOK compatibility only.
    # Private pods never run on a shared Developer API key.
    "gemini-3.1-flash-live-preview": GeminiLiveCompatibility(
        transport="developer_api",
        supports_mid_session_client_content=True,
        operator_enablement_required=True,
        vertex_locations=(),
    ),
}


@lru_cache(maxsize=1)
def _authored_one_live_model() -> str:
    from hushh_mcp.hushh_adk.manifest import ManifestLoader

    manifest = ManifestLoader.load(str(Path(__file__).parents[1] / "agents/one/agent.yaml"))
    heads = manifest.capabilities.get("heads", {})
    default_model = "gemini-3.8-live"
    return str(heads.get("live") or default_model) if isinstance(heads, dict) else default_model


def configured_one_live_model() -> str:
    """Resolve the authored Live model with explicit kill-switch/override precedence."""
    from hushh_mcp.runtime_settings import managed_live_model_override  # noqa: PLC0415

    return (
        os.getenv("ONE_LIVE_MODEL_OVERRIDE")
        or os.getenv("AGENT_ONE_ADK_MODEL")
        or managed_live_model_override()
        or _authored_one_live_model()
    ).strip()


def live_model_capabilities(model: str) -> GeminiLiveCompatibility | None:
    """Return the declarative Live capability contract for ``model`` if registered."""
    return GEMINI_LIVE_COMPATIBILITY.get(str(model or "").strip())


def private_live_model_supported(model: str) -> bool:
    compatibility = live_model_capabilities(model)
    return (
        compatibility is not None
        and compatibility.transport == "vertex"
        and compatibility.supports_mid_session_client_content
    )
