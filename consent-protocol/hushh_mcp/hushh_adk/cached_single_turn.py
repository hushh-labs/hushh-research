"""A reusable, context-cached runner for tool-free manifest genes.

``run_single_turn`` builds a fresh App and Runner for every call, so the model
re-reads the same static instruction and output schema each time. A gene whose
prompt prefix never changes (the instruction and schema) can instead keep one
App and Runner and let ADK cache that prefix where the model transport supports
it. Only the static prefix is cached. Each call still gets its own session, its
private facts travel in the one user message, and the session is deleted when
the call ends, so nothing an owner supplied is visible to another owner's call.
"""

from __future__ import annotations

import copy
import uuid
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any

from google.adk.agents import LlmAgent
from google.adk.agents.run_config import RunConfig
from google.adk.apps import App
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

from hushh_mcp.hushh_adk.context import HushhContext
from hushh_mcp.hushh_adk.events import bounded_adk_events
from hushh_mcp.hushh_adk.manifest import AgentSubagentConfig
from hushh_mcp.hushh_adk.product_activity import product_activity_plugins
from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, decode_single_turn_output
from hushh_mcp.hushh_adk.telemetry import private_telemetry
from hushh_mcp.runtime_providers.json_schema import bind_validated_output_schema

_POOL_MAX = 8


@dataclass
class _Bundle:
    agent: LlmAgent
    app_name: str
    store: InMemorySessionService
    runner: Runner
    cached: bool


_POOL: OrderedDict[tuple[str, str], _Bundle] = OrderedDict()


def _cache_config(agent: LlmAgent) -> Any | None:
    """ADK context caching where the configured transport supports it, else none."""
    try:
        from hushh_mcp.operons.mail.receipt_runner import receipt_context_cache_config
    except ImportError:  # pragma: no cover - cache helper unavailable in a trimmed runtime
        return None
    return receipt_context_cache_config(agent.model)


def _bundle(gene: AgentSubagentConfig, output_schema: Any) -> _Bundle:
    key = (str(gene.id), getattr(output_schema, "__name__", "schema"))
    held = _POOL.get(key)
    if held is not None:
        _POOL.move_to_end(key)
        return held
    agent = build_single_turn_agent(gene, output_schema=output_schema)
    config = _cache_config(agent)
    app_name = f"hushh_cached_{agent.name}"
    options: dict[str, Any] = {
        "name": app_name,
        "root_agent": agent,
        "plugins": product_activity_plugins(),
    }
    if config is not None:
        options["context_cache_config"] = config
    store = InMemorySessionService()
    bundle = _Bundle(
        agent=agent,
        app_name=app_name,
        store=store,
        runner=Runner(app=App(**options), session_service=store),
        cached=config is not None,
    )
    while len(_POOL) >= _POOL_MAX:
        _POOL.popitem(last=False)
    _POOL[key] = bundle
    return bundle


def reset_cached_single_turn_pool() -> None:
    """Drop every held Runner, for tests and for a model or manifest change."""
    _POOL.clear()


async def run_cached_single_turn(
    gene: AgentSubagentConfig,
    *,
    output_schema: Any,
    prompt: str,
    user_id: str,
    consent_token: str,
    timeout_seconds: float = 45.0,
) -> Any:
    """One schema-constrained model call on a reused, context-cached Runner."""
    text = prompt.strip()
    if not text or not user_id.strip():
        raise ValueError("A prompt and an owner are required")
    bundle = _bundle(gene, output_schema)
    schema = copy.deepcopy(bundle.agent.output_schema)
    session = await bundle.store.create_session(
        app_name=bundle.app_name, user_id=user_id, session_id=f"turn_{uuid.uuid4().hex}", state={}
    )
    answer = ""
    try:
        with (
            bind_validated_output_schema(schema),
            HushhContext(user_id=user_id, consent_token=consent_token),
        ):
            source = bundle.runner.run_async(
                user_id=user_id,
                session_id=session.id,
                new_message=types.Content(role="user", parts=[types.Part.from_text(text=text)]),
                run_config=RunConfig(max_llm_calls=1, telemetry=private_telemetry()),
            )
            async for event in bounded_adk_events(
                source,
                first_event_timeout_s=timeout_seconds,
                between_event_timeout_s=timeout_seconds,
                total_timeout_s=timeout_seconds,
            ):
                if event.error_code or event.error_message:
                    raise RuntimeError("The model reported a failure")
                if (
                    event.author == bundle.agent.name
                    and event.is_final_response()
                    and event.content
                ):
                    chunk = "".join(
                        part.text
                        for part in event.content.parts or []
                        if isinstance(part.text, str) and not part.thought
                    )
                    if chunk:
                        answer = chunk
    finally:
        await bundle.store.delete_session(
            app_name=bundle.app_name, user_id=user_id, session_id=session.id
        )
    if not answer.strip():
        raise RuntimeError("The model returned no answer")
    return decode_single_turn_output(answer.strip(), schema)


__all__ = ["reset_cached_single_turn_pool", "run_cached_single_turn"]
