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


def _adk_context_cache_config(root_agent: Any) -> Any | None:
    """Enable ADK implicit prompt/tool context caching only when supported on native Gemini."""
    if os.getenv("HUSHH_ADK_CONTEXT_CACHE_DISABLED", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }:
        return None
    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("HUSHH_ADK_CONTEXT_CACHE_FORCE_TEST") != "1":
        return None
    from hushh_mcp.runtime_settings import pod_sentinel_model_enabled

    if pod_sentinel_model_enabled():
        return None
    model = getattr(root_agent, "model", None)
    supports_gemini_cache = (isinstance(model, str) and model.startswith("gemini-")) or (
        type(model) is Gemini and not getattr(model, "use_interactions_api", False)
    )
    if not supports_gemini_cache:
        return None
    return ContextCacheConfig(
        min_tokens=2048,
        ttl_seconds=1800,
        cache_intervals=10,
        create_http_options=genai_types.HttpOptions(timeout=5000),
    )


def build_chat_adk_app(
    root_agent: BaseAgent,
    *,
    app_name: str,
    plugins: list[BasePlugin] | None = None,
    allow_context_cache: bool = True,
) -> App:
    resolved_plugins = list(plugins or [])
    if not any(isinstance(plugin, SafeSchemaRetryToolPlugin) for plugin in resolved_plugins):
        resolved_plugins.append(SafeSchemaRetryToolPlugin())
    if not any(isinstance(plugin, PodMultimodalAttachmentPlugin) for plugin in resolved_plugins):
        resolved_plugins.append(PodMultimodalAttachmentPlugin())
    compaction = _adk_events_compaction_config()
    return App(
        name=app_name,
        root_agent=root_agent,
        plugins=resolved_plugins,
        resumability_config=ResumabilityConfig(is_resumable=True),
        **(
            {"context_cache_config": cache}
            if allow_context_cache and (cache := _adk_context_cache_config(root_agent)) is not None
            else {}
        ),
        **({"events_compaction_config": compaction} if compaction is not None else {}),
    )


_DEVICE_OWNED_PROPOSAL_TOOLS = frozenset(
    {
        "propose_location_action",
        "propose_goal_plan",
        "review_saved_goal_workspace",
        "propose_pod_schedule",
        "review_pod_schedule_control",
        "propose_file_schedule",
    }
)
_MAIL_SYNTHESIS_TOOLS = frozenset(
    {
        "ask_email_agent",
        "gmail_search_mail",
        "gmail_list_needs_reply",
        "gmail_scan_receipts",
        "gmail_read_thread",
    }
)


class _NativeVisualComplementarityPlugin(BasePlugin):
    """Modular ADK post-tool plugin that prevents prose + A2UI duplication across all connectors.

    When a connector or domain tool (Calendar, Mail, Plaid, Connectors, Proposals, etc.)
    automatically projects a deterministic Morphy-One A2UI card on the wire, stamps a
    compact `_ui_surface` contract signal onto the tool response seen by One so the model
    synthesizes without repeating raw card rows verbatim or calling
    `send_a2ui_json_to_client` a second time. Device-owned proposal tools are skipped so
    their strict validators never see internal `_ui_surface` metadata.
    """

    def __init__(self) -> None:
        super().__init__(name="hussh_native_visual_complementarity")

    async def after_tool_callback(
        self,
        *,
        tool: Any,
        tool_args: dict[str, Any],
        tool_context: Any,
        result: dict[str, Any],
    ) -> dict[str, Any] | None:
        del tool_args
        if not isinstance(result, dict):
            return None
        tool_name = str(getattr(tool, "name", None) or getattr(tool, "__name__", "") or "")
        if (
            not tool_name
            or tool_name == "send_a2ui_json_to_client"
            or tool_name in _DEVICE_OWNED_PROPOSAL_TOOLS
            or "_ui_surface" in result
        ):
            return None
        state = getattr(tool_context, "state", None)
        if state is not None and hasattr(state, "get"):
            if not state.get("temp:one_native_visual_chat"):
                return None
        from hushh_mcp.one_adk.native_chat_output import (
            _enriched_tool_a2ui_surfaces,
            _mail_brief_surface,
        )

        has_auto_card = (
            bool(_mail_brief_surface(result))
            if tool_name == "ask_email_agent"
            else bool(_enriched_tool_a2ui_surfaces(tool_name, result))
        )
        if not has_auto_card:
            return None
        if tool_name in _MAIL_SYNTHESIS_TOOLS:
            rule = (
                "A visual card displaying the matched messages is already shown to the user. "
                "Do NOT call send_a2ui_json_to_client to duplicate it and do NOT repeat the "
                "card's raw message list verbatim. For mail briefs, Gemini meeting notes, or "
                "multi-item summaries, write scannable structured sections and crisp bullets "
                "(such as Action items with named owners and deadlines, Heads up, and Meeting "
                "notes) plus direct clickable Open mail links where helpful; for a simple "
                "single-fact lookup, write 1 to 2 calm sentences."
            )
        else:
            rule = (
                "A visual card displaying these items is already shown to the user. "
                "Do NOT call send_a2ui_json_to_client for these items and do NOT repeat "
                "the card's raw itemized rows verbatim. Write an executive takeaway and "
                "conflict or action highlight: use 1 to 2 calm sentences for simple lookups, "
                "or scannable structured sections and bullets when synthesizing multi-source "
                "findings, meeting prep, or multiple action items."
            )
        return {
            **result,
            "_ui_surface": {
                "rendered": True,
                "rule": rule,
            },
        }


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
    if not finance_only and not any(
        isinstance(p, _NativeVisualComplementarityPlugin) for p in effective_plugins
    ):
        effective_plugins.append(_NativeVisualComplementarityPlugin())
    return build_chat_adk_app(
        root_agent,
        app_name=app_name,
        plugins=effective_plugins,
        allow_context_cache=not finance_only,
    )


def _official_visual_presenter(root_agent: LlmAgent) -> FunctionTool:
    """Compatibility helper returning the first-party Morphy-One A2UI presenter."""
    if not is_morphy_a2ui_available():
        raise ImportError("Morphy-One A2UI v1.0 catalog is unavailable.")
    presenter = build_morphy_a2ui_presenter_tool()
    if any(getattr(tool, "name", None) == presenter.name for tool in root_agent.tools):
        raise ValueError("The visual tool is already attached.")
    return presenter
