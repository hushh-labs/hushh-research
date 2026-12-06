"""Stage-1 ADK BaseAgent for receipt preparse, Tier-0 JSON-LD enrichment, and nonce fencing.

Runs at 0 LLM calls inside the ADK SequentialAgent pipeline before Stage-2 ParallelAgent
LLM extraction. Imports BaseAgent strictly from ``google.adk.agents`` (never
``google.adk.workflow``) and keeps all telemetry strictly content-free.
"""

from __future__ import annotations

import secrets
from collections.abc import AsyncGenerator
from typing import Any

from google.adk.agents import BaseAgent
from google.adk.agents.invocation_context import InvocationContext
from google.adk.events import Event, EventActions

from hushh_mcp.operons.mail.receipt_fencing import build_batch_prompt, scope_model_input


class ReceiptPreparseAgent(BaseAgent):
    """ADK Stage-1 deterministic preparse agent (0 LLM calls).

    Reads ``session.state["preparse_chunks"]`` (each worker's bounded candidate
    inputs prepared with Tier-0 JSON-LD evidence), emits nonce-fenced per-worker
    prompts into ``session.state[f"batch_prompt_{worker_name}"]``, and records
    strictly content-free preparse statistics.
    """

    async def _run_async_impl(self, ctx: InvocationContext) -> AsyncGenerator[Event, None]:
        chunks = ctx.session.state.get("preparse_chunks")
        if not isinstance(chunks, list):
            return
        state_delta: dict[str, Any] = {}
        jsonld_hits = 0
        total_items = 0
        for entry in chunks:
            if not isinstance(entry, dict):
                continue
            worker_name = entry.get("worker_name")
            items = entry.get("items")
            if not isinstance(worker_name, str) or not isinstance(items, list):
                continue
            scoped_items: list[tuple[str, dict[str, Any]]] = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                ref = item.get("ref")
                model_input = item.get("model_input")
                if not isinstance(ref, str) or not isinstance(model_input, dict):
                    continue
                total_items += 1
                if model_input.get("structured_jsonld"):
                    jsonld_hits += 1
                scoped_items.append((ref, scope_model_input(ref, model_input)))
            nonce = secrets.token_hex(6)
            state_delta[f"batch_prompt_{worker_name}"] = build_batch_prompt(scoped_items, nonce)
        state_delta["preparse_stats"] = {
            "candidate_count": total_items,
            "jsonld_hit_count": jsonld_hits,
        }
        yield Event(
            invocation_id=ctx.invocation_id,
            author=self.name,
            actions=EventActions(state_delta=state_delta),
        )


__all__ = ["ReceiptPreparseAgent"]
