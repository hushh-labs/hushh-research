# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Manifest-driven Google ADK RunConfig builder for One Live sessions.

Keeps every Gemini Live wire knob declarative and empirically gated by the
selected model's ``GeminiLiveCompatibility`` contract so unsupported flags
(such as affective dialog or custom thinking levels on unallowlisted Vertex
models) are never emitted onto a live handshake.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any

from hushh_mcp.runtime_providers.live_compatibility import (
    configured_one_live_model,
    live_model_capabilities,
)

_TRUTHY = frozenset({"1", "true", "yes", "on", "enabled"})

# Empirically rehearsed VAD parameters on Vertex AI (us-central1):
# fast barge-in detection with tolerant end-of-speech pause so natural mid-sentence
# breathing does not truncate the speaker.
DEFAULT_VAD_PREFIX_PADDING_MS = 120
DEFAULT_VAD_SILENCE_DURATION_MS = 450


def _env_flag(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in _TRUTHY


@dataclass(frozen=True)
class LiveRunConfigOptions:
    """Inputs for constructing a native ADK BIDI ``RunConfig``."""

    model_id: str | None = None
    voice_name: str = "Leda"
    resumption_handle: str | None = None
    enable_session_resumption: bool = True
    enable_vad_tuning: bool = True
    enable_proactive_audio: bool | None = None
    enable_affective_dialog: bool | None = None
    prefix_padding_ms: int = DEFAULT_VAD_PREFIX_PADDING_MS
    silence_duration_ms: int = DEFAULT_VAD_SILENCE_DURATION_MS


def build_live_run_config(options: LiveRunConfigOptions) -> Any:
    """Build a google-adk ``RunConfig`` honoring model capabilities and kill switches."""
    from google.adk.agents.run_config import RunConfig, StreamingMode
    from google.genai import types as genai_types

    resolved_model = (options.model_id or configured_one_live_model()).strip()
    caps = live_model_capabilities(resolved_model)

    realtime_input_config = None
    if options.enable_vad_tuning and (caps is None or caps.supports_realtime_vad_tuning):
        realtime_input_config = genai_types.RealtimeInputConfig(
            automatic_activity_detection=genai_types.AutomaticActivityDetection(
                disabled=False,
                start_of_speech_sensitivity=genai_types.StartSensitivity.START_SENSITIVITY_HIGH,
                end_of_speech_sensitivity=genai_types.EndSensitivity.END_SENSITIVITY_LOW,
                prefix_padding_ms=max(0, int(options.prefix_padding_ms)),
                silence_duration_ms=max(100, int(options.silence_duration_ms)),
            ),
            activity_handling=genai_types.ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
            turn_coverage=genai_types.TurnCoverage.TURN_INCLUDES_ONLY_ACTIVITY,
        )

    proactive_requested = (
        options.enable_proactive_audio
        if options.enable_proactive_audio is not None
        else _env_flag("ONE_LIVE_PROACTIVE_AUDIO_ENABLED", default=False)
    )
    proactivity = (
        genai_types.ProactivityConfig(proactive_audio=True)
        if proactive_requested and caps is not None and caps.supports_proactive_audio
        else None
    )

    affective_requested = (
        options.enable_affective_dialog
        if options.enable_affective_dialog is not None
        else _env_flag("ONE_LIVE_AFFECTIVE_DIALOG_ENABLED", default=False)
    )
    enable_affective_dialog = (
        True
        if affective_requested and caps is not None and caps.supports_affective_dialog
        else None
    )

    session_resumption = None
    if options.enable_session_resumption and (caps is None or caps.supports_session_resumption):
        clean_handle = str(options.resumption_handle or "").strip() or None
        session_resumption = genai_types.SessionResumptionConfig(handle=clean_handle)

    clean_voice = str(options.voice_name or "Leda").strip() or "Leda"

    return RunConfig(
        streaming_mode=StreamingMode.BIDI,
        response_modalities=[genai_types.Modality.AUDIO],
        speech_config=genai_types.SpeechConfig(
            voice_config=genai_types.VoiceConfig(
                prebuilt_voice_config=genai_types.PrebuiltVoiceConfig(voice_name=clean_voice)
            )
        ),
        input_audio_transcription=genai_types.AudioTranscriptionConfig(),
        output_audio_transcription=genai_types.AudioTranscriptionConfig(),
        realtime_input_config=realtime_input_config,
        enable_affective_dialog=enable_affective_dialog,
        proactivity=proactivity,
        context_window_compression=genai_types.ContextWindowCompressionConfig(
            sliding_window=genai_types.SlidingWindow(),
        ),
        session_resumption=session_resumption,
    )
