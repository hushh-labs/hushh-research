# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Declarative voice placement and readiness policy for private pods.

Unifies Google Cloud BYOC, Confidential Sandbox (``ace``), and Azure BYOC
honest-disablement rules into one small typed operon shared by
``pod_capabilities`` and live session admission.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from hushh_mcp.runtime_providers.live_compatibility import (
    configured_one_live_model,
    live_model_capabilities,
    private_live_model_supported,
)

ResumptionMode = Literal["authority_bound_pod", "ephemeral_public", "disabled"]


@dataclass(frozen=True)
class VoicePlacementDecision:
    """Honest, placement-aware voice capability decision."""

    available: bool
    reason: str | None
    platform: str
    model_id: str | None
    transport: str | None
    resumption_mode: ResumptionMode
    guidance: str | None = None

    def to_capability_dict(self) -> dict[str, object]:
        """Exact wire shape preserved for ``/pod/info`` ``capabilities.voice``."""
        return {"available": self.available, "reason": self.reason}


def evaluate_voice_placement(
    *,
    platform: str,
    voice_enabled: bool,
    owner_ai_in_force: bool,
    vertex_configured: bool,
    model_id: str | None = None,
) -> VoicePlacementDecision:
    """Decide whether a pod placement may admit native Gemini Live voice."""
    clean_platform = str(platform or "local").strip().lower()
    active_model = (model_id or configured_one_live_model()).strip()

    # Non-Google-Cloud owner hosts explicitly disable Live voice regardless of
    # any ambient Google credentials; owners keep full typed chat.
    if clean_platform in {"azure", "aws"}:
        return VoicePlacementDecision(
            available=False,
            reason="voice_disabled",
            platform=clean_platform,
            model_id=None,
            transport=None,
            resumption_mode="disabled",
            guidance=(
                "Live Voice is disabled on Azure and AWS pods. "
                "Use typed chat for your private agent."
            ),
        )

    if not voice_enabled:
        return VoicePlacementDecision(
            available=False,
            reason="voice_disabled",
            platform=clean_platform,
            model_id=None,
            transport=None,
            resumption_mode="disabled",
            guidance="Live Voice is disabled by runtime configuration.",
        )

    if owner_ai_in_force:
        return VoicePlacementDecision(
            available=False,
            reason="owner_ai_selected",
            platform=clean_platform,
            model_id=None,
            transport=None,
            resumption_mode="disabled",
            guidance="Live Voice runs on managed Gemini and does not stand in for your selected AI.",
        )

    if not vertex_configured:
        return VoicePlacementDecision(
            available=False,
            reason="no_vertex_model",
            platform=clean_platform,
            model_id=None,
            transport=None,
            resumption_mode="disabled",
            guidance="Configure a Google Cloud Vertex AI project to enable Live Voice.",
        )

    if not private_live_model_supported(active_model):
        return VoicePlacementDecision(
            available=False,
            reason="native_live_model_unavailable",
            platform=clean_platform,
            model_id=active_model or None,
            transport=None,
            resumption_mode="disabled",
            guidance="Configured Live model is not qualified for Vertex AI private pods.",
        )

    caps = live_model_capabilities(active_model)
    return VoicePlacementDecision(
        available=True,
        reason=None,
        platform=clean_platform,
        model_id=active_model,
        transport=caps.transport if caps is not None else "vertex",
        resumption_mode="authority_bound_pod",
        guidance=None,
    )
