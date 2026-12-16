# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""ADK 2.15 BasePlugins for Finance semantic acceleration and latency/cost telemetry.

Registration order in ``chat_adk_app.py`` (load-bearing):
  01 SafeSchemaRetryToolPlugin
  02 PodMultimodalAttachmentPlugin
  03 FinanceSemanticAcceleratorPlugin (this module)
  04 FinanceLatencyBudgetPlugin (this module)

Principle 9 hard boundaries:
- ``FinanceSemanticAcceleratorPlugin`` is strictly advisory. It NEVER skips Root One,
  NEVER modifies Layer 1 system instructions, and NEVER hides non-Finance tools
  (Mail, Calendar, Drive, Career remain visible on compound prompts).
- Speculative prefetchers are strictly zero-LLM, read-only, owner-bound, and
  cancelled shield-free in ``after_run_callback`` via ``task.cancel()``.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any

from google.adk.plugins.base_plugin import BasePlugin
from google.genai import types as genai_types

from hushh_mcp.one_adk.agui_turn_timing import (
    current_turn_timing,
    record_finance_prefetch,
    record_finance_preroute,
    record_finance_stage,
    record_finance_thinking_level,
)
from hushh_mcp.one_adk.prompt_kernel import STATE_FINANCE_LAYER3_PREWARM
from hushh_mcp.one_adk.semantic_prerouter import (
    FinancePreRouteDecision,
    FinanceSemanticPreRouter,
    get_finance_semantic_prerouter,
)
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.runtime_settings import (
    one_finance_chat_semantic_brain_enabled,
    one_finance_cross_agent_flywheel_enabled,
)

PrefetchFactory = Callable[[str, FinancePreRouteDecision], Awaitable[Any]]
STATE_FINANCE_ROUTE_ID = "temp:one_finance_route_id"

_QUOTE_STAGE_TOOLS = frozenset(
    {"get_market_quotes", "get_cached_stock_verdict", "get_stock_verdict"}
)
_SKILL_STAGE_TOOLS = frozenset({"load_skill", "load_skill_resource"})


@dataclass
class _TurnPrefetchState:
    owner_id: str
    decision: FinancePreRouteDecision
    tasks: dict[str, asyncio.Task[Any]] = field(default_factory=dict)


def _extract_user_query(invocation_context: Any) -> str:
    content = getattr(invocation_context, "user_content", None)
    parts = getattr(content, "parts", None) or []
    chunks = [
        text.strip()
        for part in parts
        if isinstance((text := getattr(part, "text", None)), str) and text.strip()
    ]
    return "\n".join(chunks)


def _extract_owner_id(invocation_context: Any) -> str:
    session = getattr(invocation_context, "session", None)
    state = getattr(session, "state", None)
    if isinstance(state, dict):
        from_state = str(state.get(STATE_USER_ID) or "").strip()
        if from_state:
            return from_state
    return str(getattr(session, "user_id", "") or "").strip()


async def _default_quote_prefetch(
    owner_id: str, decision: FinancePreRouteDecision
) -> dict[str, Any] | None:
    del owner_id  # Public market quotes never send owner identity upstream.
    if not decision.extracted_tickers:
        return None
    from hushh_mcp.one_adk.finance_market_tools import get_market_quotes

    return await get_market_quotes(list(decision.extracted_tickers))


async def _default_verdict_prefetch(
    owner_id: str, decision: FinancePreRouteDecision
) -> dict[str, Any] | None:
    del owner_id
    if not decision.extracted_tickers:
        return None
    from hushh_mcp.one_adk.finance_market_tools import get_cached_stock_verdict

    return await get_cached_stock_verdict(decision.extracted_tickers[0])


async def _default_pod_pkm_prefetch(
    owner_id: str, decision: FinancePreRouteDecision
) -> dict[str, Any] | None:
    del decision
    if not owner_id or owner_id.startswith("anonymous:"):
        return None
    from hushh_mcp.services.pod_pkm_resolver import resolve_pod_pkm_store

    store = await resolve_pod_pkm_store(owner_id)
    if store is None:
        return None
    result = await store.read_financial_mirror(owner_id, expected_owner_id=owner_id)
    return result if isinstance(result, dict) else None


async def _default_advisors_prefetch(
    owner_id: str, decision: FinancePreRouteDecision
) -> dict[str, Any] | None:
    del decision
    if not owner_id or owner_id.startswith("anonymous:"):
        return None
    from hushh_mcp.one_adk.advisor_tools import _load_advisors_state

    return await _load_advisors_state(owner_id)


_IN_PREFETCH_TASK: ContextVar[bool] = ContextVar("one_in_finance_prefetch", default=False)


async def _run_prefetch(
    factory: PrefetchFactory,
    owner_id: str,
    decision: FinancePreRouteDecision,
) -> dict[str, Any] | None:
    token = _IN_PREFETCH_TASK.set(True)
    try:
        res = await factory(owner_id, decision)
        return res if isinstance(res, dict) else None
    finally:
        _IN_PREFETCH_TASK.reset(token)


_DEFAULT_PREFETCHERS: dict[str, PrefetchFactory] = {
    "yahoo_quote_fast": _default_quote_prefetch,
    "renaissance_verdict": _default_verdict_prefetch,
    "pod_pkm_portfolio": _default_pod_pkm_prefetch,
    "pod_pkm_plaid_nws": _default_pod_pkm_prefetch,
    "advisors_feed": _default_advisors_prefetch,
}

_ACTIVE_ACCELERATOR_CTX: ContextVar[tuple["FinanceSemanticAcceleratorPlugin", str] | None] = (
    ContextVar("one_active_finance_accelerator", default=None)
)


async def consume_active_finance_prefetch(
    target: str,
    *,
    expected_owner_id: str | None = None,
    timeout_s: float = 0.25,
) -> Any | None:
    """Consume a speculative pre-warmed lookup for the active ADK invocation, if available."""
    if _IN_PREFETCH_TASK.get():
        return None
    active = _ACTIVE_ACCELERATOR_CTX.get()
    if active is None:
        return None
    plugin, invocation_id = active
    return await plugin.consume_prefetched_value(
        invocation_id,
        target,
        expected_owner_id=expected_owner_id,
        timeout_s=timeout_s,
    )


class FinanceSemanticAcceleratorPlugin(BasePlugin):
    """Advisory ADK 2.15 plugin: offline ONNX pre-router + zero-LLM prefetch + ThinkingConfig."""

    def __init__(
        self,
        *,
        router: FinanceSemanticPreRouter | None = None,
        prefetchers: dict[str, PrefetchFactory] | None = None,
    ) -> None:
        super().__init__(name="hussh_finance_semantic_accelerator")
        self._router = router
        self._prefetchers = (
            dict(prefetchers) if prefetchers is not None else dict(_DEFAULT_PREFETCHERS)
        )
        self._turns: dict[str, _TurnPrefetchState] = {}

    def _get_router(self) -> FinanceSemanticPreRouter:
        return self._router or get_finance_semantic_prerouter()

    async def before_run_callback(self, *, invocation_context: Any) -> Any | None:
        if not one_finance_chat_semantic_brain_enabled():
            return None
        invocation_id = str(getattr(invocation_context, "invocation_id", "") or "")
        if not invocation_id:
            return None
        query = _extract_user_query(invocation_context)
        if not query:
            return None
        owner_id = _extract_owner_id(invocation_context)
        allow_flywheel = bool(owner_id and one_finance_cross_agent_flywheel_enabled(owner_id))
        decision = await self._get_router().classify(query, allow_phase4_flywheel=allow_flywheel)
        record_finance_preroute(
            route=decision.route_id,
            score=decision.score,
            elapsed_ms=decision.elapsed_ms,
        )
        session = getattr(invocation_context, "session", None)
        state = getattr(session, "state", None)
        if not decision.matched:
            if isinstance(state, dict):
                state.pop(STATE_FINANCE_ROUTE_ID, None)
            return None

        if isinstance(state, dict):
            state[STATE_FINANCE_ROUTE_ID] = decision.route_id
            if decision.layer3_slice:
                state[STATE_FINANCE_LAYER3_PREWARM] = decision.layer3_slice

        # Launch strictly zero-LLM read-only prefetch tasks (never for finance.wallet_cards).
        turn_state = _TurnPrefetchState(owner_id=owner_id, decision=decision)
        _ACTIVE_ACCELERATOR_CTX.set((self, invocation_id))
        if decision.route_id != "finance.wallet_cards":
            shared_pkm_task: asyncio.Task[Any] | None = None
            for target in decision.prefetch_targets:
                factory = self._prefetchers.get(target)
                if factory is None:
                    continue
                if target in {"pod_pkm_portfolio", "pod_pkm_plaid_nws", "advisors_feed"} and (
                    not owner_id or owner_id.startswith("anonymous:")
                ):
                    continue
                # Deduplicate identical Pod PKM mirror reads when both portfolio and Plaid targets match.
                if (
                    target in {"pod_pkm_portfolio", "pod_pkm_plaid_nws"}
                    and factory is _default_pod_pkm_prefetch
                ):
                    if shared_pkm_task is None:
                        shared_pkm_task = asyncio.create_task(
                            _run_prefetch(factory, owner_id, decision),
                            name=f"finance_prefetch:pod_pkm_mirror:{invocation_id[:8]}",
                        )
                    turn_state.tasks[target] = shared_pkm_task
                    continue
                turn_state.tasks[target] = asyncio.create_task(
                    _run_prefetch(factory, owner_id, decision),
                    name=f"finance_prefetch:{target}:{invocation_id[:8]}",
                )
        self._turns[invocation_id] = turn_state
        return None

    async def before_model_callback(
        self,
        *,
        callback_context: Any,
        llm_request: Any,
    ) -> Any | None:
        if not one_finance_chat_semantic_brain_enabled():
            return None
        invocation_id = str(getattr(callback_context, "invocation_id", "") or "")
        turn_state = self._turns.get(invocation_id)
        if turn_state is None or not turn_state.decision.matched:
            return None
        _ACTIVE_ACCELERATOR_CTX.set((self, invocation_id))

        # Principle 9 & prefix-cache coherence:
        # Never mutate llm_request.config.system_instruction (Layer 1 stays byte-identical)
        # and never prune/hide non-Finance tools from llm_request.config.tools.
        config = getattr(llm_request, "config", None)
        if config is None:
            return None
        level = turn_state.decision.thinking_level
        if level in {"MINIMAL", "LOW", "MEDIUM", "HIGH"}:
            raw_model = getattr(llm_request, "model", None)
            model_name = (
                raw_model.strip()
                if isinstance(raw_model, str) and raw_model.strip()
                else str(getattr(raw_model, "model", "") or "").strip()
            )
            if not model_name and raw_model is None:
                model_name = "gemini-4-hydrogen"
            try:
                from hushh_mcp.runtime_providers.gemini_config import (
                    is_supported_gemini_text_model,
                    thinking_config_for,
                )

                # Scope Gemini ThinkingConfig strictly to supported Gemini 3.8/4 text models so
                # Managed Azure, BYOK OpenAI, Anthropic, and Gemini 2.5 never receive invalid configs.
                if model_name and is_supported_gemini_text_model(model_name):
                    existing = getattr(config, "thinking_config", None)
                    include_thoughts = getattr(existing, "include_thoughts", None)
                    coerced = thinking_config_for(model_name, level, genai_types)
                    resolved_level = getattr(coerced, "thinking_level", None)
                    if resolved_level is not None:
                        config.thinking_config = genai_types.ThinkingConfig(
                            thinking_level=resolved_level,
                            **(
                                {"include_thoughts": include_thoughts}
                                if isinstance(include_thoughts, bool)
                                else {}
                            ),
                        )
                        record_finance_thinking_level(level)
            except Exception:  # noqa: BLE001 - fall back to provider default on unsupported SDK enum
                pass
        return None

    async def consume_prefetched_value(
        self,
        invocation_id: str,
        target: str,
        *,
        expected_owner_id: str | None = None,
        timeout_s: float = 0.25,
    ) -> Any | None:
        """Read a speculative zero-LLM prefetched value for the active turn, if ready."""
        turn_state = self._turns.get(invocation_id)
        if turn_state is None:
            return None
        if expected_owner_id is not None and turn_state.owner_id != expected_owner_id:
            return None
        task = turn_state.tasks.get(target)
        if task is None:
            return None
        started = time.perf_counter()
        try:
            value = await asyncio.wait_for(asyncio.shield(task), timeout=max(0.01, timeout_s))
        except Exception:  # noqa: BLE001 - miss falls back to direct tool read
            record_finance_prefetch(
                wait_ms=(time.perf_counter() - started) * 1000.0,
                hit=False,
            )
            return None
        record_finance_prefetch(
            wait_ms=(time.perf_counter() - started) * 1000.0,
            hit=value is not None,
        )
        return value

    async def after_run_callback(self, *, invocation_context: Any) -> None:
        invocation_id = str(getattr(invocation_context, "invocation_id", "") or "")
        active = _ACTIVE_ACCELERATOR_CTX.get()
        if active is not None and active[1] == invocation_id:
            _ACTIVE_ACCELERATOR_CTX.set(None)
        turn_state = self._turns.pop(invocation_id, None)
        session = getattr(invocation_context, "session", None)
        state = getattr(session, "state", None)
        if isinstance(state, dict):
            state.pop(STATE_FINANCE_LAYER3_PREWARM, None)
        if turn_state is None:
            return
        pending: list[asyncio.Task[Any]] = []
        for task in turn_state.tasks.values():
            if not task.done():
                task.cancel()
                pending.append(task)
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)


class FinanceLatencyBudgetPlugin(BasePlugin):
    """Captures Finance stage timings and cost counters into TurnTiming."""

    def __init__(self) -> None:
        super().__init__(name="hussh_finance_latency_budget")
        self._tool_starts: dict[str, tuple[str, float]] = {}

    async def before_tool_callback(
        self,
        *,
        tool: Any,
        tool_args: dict[str, Any],
        tool_context: Any,
    ) -> dict[str, Any] | None:
        del tool_args
        tool_name = str(getattr(tool, "name", None) or getattr(tool, "__name__", "") or "")
        call_id = str(getattr(tool_context, "function_call_id", "") or tool_name)
        if tool_name in _SKILL_STAGE_TOOLS or tool_name in _QUOTE_STAGE_TOOLS:
            self._tool_starts[call_id] = (tool_name, time.perf_counter())
        return None

    async def after_tool_callback(
        self,
        *,
        tool: Any,
        tool_args: dict[str, Any],
        tool_context: Any,
        result: dict[str, Any],
    ) -> dict[str, Any] | None:
        del tool_args, result
        tool_name = str(getattr(tool, "name", None) or getattr(tool, "__name__", "") or "")
        call_id = str(getattr(tool_context, "function_call_id", "") or tool_name)
        entry = self._tool_starts.pop(call_id, None)
        if entry is None:
            return None
        started_tool, started_at = entry
        elapsed_ms = (time.perf_counter() - started_at) * 1000.0
        if started_tool in _SKILL_STAGE_TOOLS:
            record_finance_stage("skill_load", elapsed_ms)
        elif started_tool in _QUOTE_STAGE_TOOLS:
            record_finance_stage("quote_fetch", elapsed_ms)
        return None

    async def after_model_callback(
        self,
        *,
        callback_context: Any,
        llm_response: Any,
    ) -> Any | None:
        del callback_context
        if getattr(llm_response, "partial", False):
            return None
        timing = current_turn_timing()
        if timing is not None:
            timing.cost_usd_est = timing.computed_cost_usd_est()
        return None


__all__ = [
    "FinanceLatencyBudgetPlugin",
    "FinanceSemanticAcceleratorPlugin",
]
