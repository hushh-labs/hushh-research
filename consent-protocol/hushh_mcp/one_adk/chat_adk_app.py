"""Canonical ADK App setup for resumable private-agent chat."""

from __future__ import annotations

import os
from typing import Any

from google.adk.agents import BaseAgent, LlmAgent
from google.adk.agents.context_cache_config import ContextCacheConfig
from google.adk.apps import App, ResumabilityConfig
from google.adk.apps.app import EventsCompactionConfig
from google.adk.models.google_llm import Gemini
from google.adk.plugins.base_plugin import BasePlugin
from google.adk.tools import FunctionTool
from google.genai import types as genai_types

from hushh_mcp.one_adk.finance_a2ui import (
    send_a2ui_json_to_client as send_legacy_finance_a2ui_to_client,
)
from hushh_mcp.one_adk.morphy_a2ui_toolset import (
    build_morphy_a2ui_presenter_tool,
    is_morphy_a2ui_available,
)
from hushh_mcp.one_adk.multimodal_attachments import PodMultimodalAttachmentPlugin
from hushh_mcp.one_adk.tool_retry_plugin import SafeSchemaRetryToolPlugin


def _adk_events_compaction_config(summarizer: Any | None = None) -> Any | None:
    """Return ADK event compaction only when a consent-safe summarizer is explicitly supplied.

    Fail closed when ``summarizer`` is ``None``: ADK 2.15's default
    ``LlmEventSummarizer`` persists summaries directly into durable session
    storage without excluding revoked ``tagged_bundles`` or private account and
    portfolio invocations, colliding with the consent-safe dual-plane horizon in
    ``rolling_horizon.py`` and ``chat_memory.py``.
    """
    if summarizer is None:
        return None
    if os.getenv("HUSHH_ADK_EVENTS_COMPACTION_DISABLED", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }:
        return None
    if (
        os.getenv("PYTEST_CURRENT_TEST")
        and os.getenv("HUSHH_ADK_EVENTS_COMPACTION_FORCE_TEST") != "1"
    ):
        return None
    return EventsCompactionConfig(
        compaction_interval=12,
        overlap_size=2,
        token_threshold=48000,
        event_retention_size=8,
        summarizer=summarizer,
    )


def _adk_context_cache_config(
    root_agent: Any,
    *,
    ttl_seconds: int | None = None,
) -> Any | None:
    """Enable ADK implicit/explicit prompt+tool context caching when transport supports it.

    On Sentinel pods, caching stays off unless ``SENTINEL_CONTEXT_CACHE_ENABLED=1``
    (matching ``receipt_runner.py``), with an active-chat default TTL of 900s
    (and 300s override for ephemeral committee dossiers).
    """
    if os.getenv("HUSHH_ADK_CONTEXT_CACHE_DISABLED", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }:
        return None
    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("HUSHH_ADK_CONTEXT_CACHE_FORCE_TEST") != "1":
        return None
    from google.adk.models.anthropic_llm import AnthropicLlm

    from hushh_mcp.runtime_settings import pod_sentinel_model_enabled

    sentinel_active = pod_sentinel_model_enabled()
    sentinel_cache_opt_in = os.getenv("SENTINEL_CONTEXT_CACHE_ENABLED") == "1"
    if sentinel_active and not sentinel_cache_opt_in:
        return None
    model = getattr(root_agent, "model", None)
    supports_prefix_cache = (
        (isinstance(model, str) and model.startswith("gemini-"))
        or (type(model) is Gemini and not getattr(model, "use_interactions_api", False))
        or isinstance(model, AnthropicLlm)
    )
    if not supports_prefix_cache:
        return None
    resolved_ttl = ttl_seconds if ttl_seconds is not None else (900 if sentinel_active else 1800)
    return ContextCacheConfig(
        min_tokens=2048,
        ttl_seconds=int(resolved_ttl),
        cache_intervals=10,
        create_http_options=genai_types.HttpOptions(timeout=5000),
    )


def build_chat_adk_app(
    root_agent: BaseAgent,
    *,
    app_name: str,
    plugins: list[BasePlugin] | None = None,
    allow_context_cache: bool = True,
    context_cache_ttl_seconds: int | None = None,
    summarizer: Any | None = None,
) -> App:
    resolved_plugins = list(plugins or [])
    if not any(isinstance(plugin, SafeSchemaRetryToolPlugin) for plugin in resolved_plugins):
        resolved_plugins.insert(0, SafeSchemaRetryToolPlugin())
    if not any(isinstance(plugin, PodMultimodalAttachmentPlugin) for plugin in resolved_plugins):
        retry_idx = next(
            (
                i
                for i, plugin in enumerate(resolved_plugins)
                if isinstance(plugin, SafeSchemaRetryToolPlugin)
            ),
            -1,
        )
        resolved_plugins.insert(retry_idx + 1, PodMultimodalAttachmentPlugin())
    compaction = _adk_events_compaction_config(summarizer=summarizer)
    return App(
        name=app_name,
        root_agent=root_agent,
        plugins=resolved_plugins,
        resumability_config=ResumabilityConfig(is_resumable=True),
        **(
            {"context_cache_config": cache}
            if allow_context_cache
            and (
                cache := _adk_context_cache_config(
                    root_agent, ttl_seconds=context_cache_ttl_seconds
                )
            )
            is not None
            else {}
        ),
        **({"events_compaction_config": compaction} if compaction is not None else {}),
    )


def build_native_visual_chat_app(
    root_agent: LlmAgent,
    *,
    app_name: str,
    plugins: list[BasePlugin] | None = None,
    finance_only: bool = False,
) -> App:
    """Attach the first-party Morphy-One A2UI v1.0 presenter to a top-level private agent."""
    if root_agent.name != "one" or root_agent.parent_agent is not None:
        raise ValueError("Only the top-level private agent can compose A2UI surfaces.")

    if not is_morphy_a2ui_available():
        raise ValueError("Morphy-One A2UI v1.0 catalog is unavailable.")

    if finance_only:
        presenter = FunctionTool(send_legacy_finance_a2ui_to_client)
    else:
        presenter = build_morphy_a2ui_presenter_tool()

    if any(getattr(tool, "name", None) == presenter.name for tool in root_agent.tools):
        raise ValueError("The visual tool is already attached.")

    legacy_finance_cards = {
        "show_portfolio_card",
        "show_portfolio_upload",
        "show_market_gainers",
        "show_stock_preview",
    }
    root_agent.tools = [
        tool
        for tool in root_agent.tools
        if getattr(tool, "__name__", None) not in legacy_finance_cards
        and getattr(tool, "name", None) not in legacy_finance_cards
    ]
    root_agent.tools.append(presenter)
    effective_plugins: list[BasePlugin] = list(plugins or [])
    resolved_summarizer: Any | None = None
    if not finance_only:
        from hushh_mcp.runtime_settings import one_finance_chat_semantic_brain_enabled

        semantic_brain = one_finance_chat_semantic_brain_enabled()
        if semantic_brain:
            from hushh_mcp.one_adk.consent_safe_summarizer import ConsentSafeEventSummarizer
            from hushh_mcp.one_adk.finance_accelerator_plugin import (
                FinanceLatencyBudgetPlugin,
                FinanceSemanticAcceleratorPlugin,
            )

            # The app installs retry and attachment handling before these hooks.
            # A visual plugin returning a result would suppress later callbacks.
            # Project tool results only when the native stream is encoded.
            if not any(isinstance(p, FinanceSemanticAcceleratorPlugin) for p in effective_plugins):
                effective_plugins.append(FinanceSemanticAcceleratorPlugin())
            if not any(isinstance(p, FinanceLatencyBudgetPlugin) for p in effective_plugins):
                effective_plugins.append(FinanceLatencyBudgetPlugin())

            def _live_revoked_bundles() -> tuple[str, ...]:
                try:
                    from hushh_mcp.services.pod_consent_revocation import installed_revocation_list

                    held = installed_revocation_list()
                    if held is not None and held.revoked:
                        return tuple(held.revoked)
                except Exception:  # noqa: BLE001
                    pass
                return ()

            resolved_summarizer = ConsentSafeEventSummarizer(
                max_output_tokens=768,
                revoked_bundles_provider=_live_revoked_bundles,
            )
    return build_chat_adk_app(
        root_agent,
        app_name=app_name,
        plugins=effective_plugins,
        allow_context_cache=not finance_only,
        summarizer=resolved_summarizer,
    )
