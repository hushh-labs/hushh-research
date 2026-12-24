"""Which Gemini text model this owner's agent runs on when no sealed key names one.

The owner's choice lives in the agent's own configuration record (``pod_config``),
never in the hub: a pod has no database, so the hub's ``one_model_preferences`` row
cannot reach a turn. The catalog stays the only authority on what may be chosen, and a
choice it no longer offers falls back to the deployment default instead of failing.
"""

from __future__ import annotations

from hushh_mcp.runtime_providers.model_catalog import (
    TextModelChoice,
    is_selectable_text_model,
    selectable_text_models,
)
from hushh_mcp.services.pod_config import active_pod_config


def _choice_applies(provider: str) -> bool:
    """Only an agent on Gemini chooses, and a hosted pilot stays on its admitted model."""
    if provider != "gemini":
        return False
    from hushh_mcp.services.private_gcp_deployment import (  # noqa: PLC0415
        hosted_runtime_deployment,
    )

    return hosted_runtime_deployment() is None


def owner_text_model(provider: str, default_model: str) -> str:
    """The owner's chosen model, else ``default_model``."""
    chosen = active_pod_config().text_model
    if chosen and is_selectable_text_model(chosen) and _choice_applies(provider):
        return chosen
    return default_model


def owner_text_model_choices(
    provider: str | None, *, owner_key: bool
) -> tuple[TextModelChoice, ...]:
    """What this owner may pick now; empty when a pick would change nothing.

    An owner key carries its own model, so the choice is made with that key instead.
    """
    if owner_key or not _choice_applies(str(provider or "")):
        return ()
    return selectable_text_models()


__all__ = ["owner_text_model", "owner_text_model_choices"]
