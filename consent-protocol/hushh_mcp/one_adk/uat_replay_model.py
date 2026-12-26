"""One synthetic first-turn selection through the UAT sandbox's Sentinel only."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from contextlib import AsyncExitStack
from typing import Any

from google.adk.models.llm_request import LlmRequest
from google.genai import types

from hushh_mcp.runtime_providers.gemini_config import (
    build_generate_content_config,
    thinking_config_for,
)
from hushh_mcp.runtime_providers.lifecycle import finish_owned_cleanup
from hushh_mcp.runtime_providers.sentinel_gemini import build_sentinel_genai_client
from hushh_mcp.runtime_settings import pod_sentinel_model_enabled
from scripts.eval_one_first_tool import _first_response, gateway_action_ids

MODEL = "gemini-4-hydrogen"
_TIMEOUT_SECONDS = 60


async def _close(client: Any) -> None:
    # The SDK explicitly leaves caller-supplied HTTPX clients open. Sentinel
    # constructs both transports for this client alone.
    options = getattr(getattr(client, "_api_client", None), "_http_options", None)
    async with asyncio.timeout(5), AsyncExitStack() as stack:
        if sync_http := getattr(options, "httpx_client", None):
            stack.callback(sync_http.close)
        if async_http := getattr(options, "httpx_async_client", None):
            stack.push_async_callback(async_http.aclose)
        stack.callback(client.close)
        stack.push_async_callback(client.aio.aclose)


def _grade(response: Any, names: set[str]) -> str | None:
    # Keep the frozen parser's ordering and vocabulary. An arbitrary function
    # name must never impersonate a gateway call by embedding a colon.
    if not response.candidates or response.candidates[0].finish_reason != types.FinishReason.STOP:
        raise ValueError("Incomplete first turn")
    parsed = _first_response(response, names, gateway_action_ids())
    for part in response.candidates[0].content.parts:
        call = getattr(part, "function_call", None)
        if call is None:
            continue
        if (
            getattr(part, "thought", False)
            or not isinstance(call.name, str)
            or not call.name.strip()
        ):
            raise ValueError("Invalid first function call")
        if call.name not in names:
            return "unknown_tool"
        break
    grade: str | None = parsed.grade
    return grade


async def select_first_tool(request: LlmRequest) -> tuple[str | None, str]:
    """Accept only an isolated synthetic first turn. Never run the ADK tool registry."""
    if (
        (os.getenv("HUSHH_DEPLOY_ENV") or os.getenv("ENVIRONMENT")) != "uat"
        or os.getenv("HUSSH_SENTINEL_VERTEX_PROJECT") != "hushh-pda-uat"
        or not pod_sentinel_model_enabled()
    ):
        raise RuntimeError("UAT replay unavailable")

    if len(request.contents) != 1 or request.contents[0].role != "user":
        raise ValueError("Expected one synthetic user turn")
    parts = request.contents[0].parts
    if not parts or any(not (part.text or "").strip() or part.thought for part in parts):
        raise ValueError("Expected text-only input")
    contents = [types.Content(role="user", parts=[types.Part(text=p.text) for p in parts])]
    instruction = request.config.system_instruction
    if instruction is not None and not isinstance(instruction, str):
        raise ValueError("Expected text-only system instruction")
    controls = request.config.tool_config
    calling = controls.function_calling_config if controls else None
    declarations = [
        declaration
        for tool in request.config.tools or []
        if isinstance(tool, types.Tool)
        for declaration in tool.function_declarations or []
    ]
    names = {item.name for item in declarations if item.name}
    if not names or len(names) != len(declarations):
        raise ValueError("Invalid function roster")
    # Same name-set fingerprint as scripts/eval_one_first_tool_context.py.
    digest = hashlib.sha256(json.dumps(sorted(names)).encode()).hexdigest()
    requested = request.config.thinking_config
    level = requested.thinking_level if requested else None
    if level is None or level == types.ThinkingLevel.THINKING_LEVEL_UNSPECIFIED:
        level = types.ThinkingLevel.LOW
    thinking = thinking_config_for(MODEL, level, types)
    if requested is not None:
        thinking.include_thoughts = requested.include_thoughts
    # Build fresh: never forward native tools, cached content, caller HTTP
    # options, routing settings, or executable callables from the ADK request.
    config = build_generate_content_config(
        types,
        MODEL,
        system_instruction=instruction,
        tools=[types.Tool(function_declarations=declarations)],
        tool_config=types.ToolConfig(function_calling_config=calling) if calling else None,
        automatic_function_calling=types.AutomaticFunctionCallingConfig(disable=True),
        # SDK continuation hops are independent of HTTP retries and tool execution.
        automatic_continuation=False,
        http_options=types.HttpOptions(
            timeout=_TIMEOUT_SECONDS * 1000, retry_options=types.HttpRetryOptions(attempts=1)
        ),
        thinking_config=thinking,
        max_output_tokens=16384,
    )
    try:
        client = build_sentinel_genai_client(location="global")
        try:
            async with asyncio.timeout(_TIMEOUT_SECONDS):
                response = await client.aio.models.generate_content(
                    model=MODEL, contents=contents, config=config
                )
            return _grade(response, names), digest
        finally:
            await finish_owned_cleanup(_close(client))
    except Exception:
        # Provider failures can echo prompts, URLs or response bodies.
        raise RuntimeError("UAT first-turn selection failed") from None
