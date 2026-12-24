"""Close invocation-owned model resources; never close a shared cached client."""

from __future__ import annotations

import asyncio
from collections.abc import Coroutine
from typing import Any


async def finish_owned_cleanup(cleanup: Coroutine[Any, Any, None]) -> None:
    """Join owned teardown before returning cancellation; keep no finished task."""
    task = asyncio.create_task(cleanup, name="owned-provider-cleanup")
    cancelled = False
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            cancelled = True
        except Exception:
            break
    if cancelled:
        if not task.cancelled():
            task.exception()
        raise asyncio.CancelledError
    task.result()


async def close_owned_model_client(client: Any) -> None:
    await finish_owned_cleanup(_close_client(client))


async def _close_client(client: Any) -> None:
    from google.genai import Client

    from hushh_mcp.runtime_providers.anthropic_transport import AnthropicTransport
    from hushh_mcp.runtime_providers.openai_responses_transport import OpenAIResponsesTransport
    from hushh_mcp.runtime_providers.vertex_failover import VertexRegionalClient

    if isinstance(client, Client):
        try:
            await client.aio.aclose()
        finally:
            client.close()
    elif isinstance(client, (AnthropicTransport, OpenAIResponsesTransport, VertexRegionalClient)):
        await client.aclose()


async def close_owned_adk_model(model: Any) -> None:
    from google.adk.models import Gemini
    from google.adk.models.anthropic_llm import AnthropicLlm

    if isinstance(model, AnthropicLlm):
        cached = model.__dict__.pop("_anthropic_client", None)
        if cached is not None and getattr(model, "client", None) is None:
            close_fn = getattr(cached, "close", None)
            if callable(close_fn):
                res = close_fn()
                if hasattr(res, "__await__"):
                    await finish_owned_cleanup(res)
        return
    if not isinstance(model, Gemini):
        return
    # Read only existing storage: evaluating api_client would open an unused
    # client. ADK 2.14's pinned descriptor caches by event loop and provides no
    # eviction API. Remove only this invocation's loop, never another loop.
    client = model.__dict__.pop("api_client", None)
    if client is None and (cache := model.__dict__.get("_per_loop_api_client")) is not None:
        with cache._lock:
            client = cache._values.pop(asyncio.get_running_loop(), None)
    if client is not None:
        await close_owned_model_client(client)
