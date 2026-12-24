"""Native Anthropic Messages API transport adapter.

Supports multi-turn tool calling (`tool_use` / `tool_result` block coalescing with
strict user/assistant role alternation), tool-name wire aliasing, usage reporting,
and streaming `text_delta` + `input_json_delta` tool-call accumulation.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any, AsyncIterator

from .base import ProviderTransport
from .normalized import (
    NormalizedChunk,
    NormalizedFunctionCall,
    NormalizedResponse,
    NormalizedUsage,
)
from .openai_transport import _parse_args, tool_json
from .translate import NeutralRequest, NeutralTool

ANTHROPIC_API_BASE_URL = "https://api.anthropic.com"
_DEFAULT_MAX_TOKENS = 4096
_WIRE_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_TOOL_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def wire_name(name: str) -> str:
    """Return ``name`` unchanged when Anthropic accepts it, else a stable 64-char alias."""
    if _WIRE_NAME_RE.fullmatch(name):
        return name
    digest = hashlib.sha256(name.encode("utf-8")).hexdigest()[:8]
    return f"{re.sub(r'[^A-Za-z0-9_-]', '_', name)[:55]}_{digest}"


def _aliases(request: NeutralRequest) -> dict[str, str]:
    """Map wire-sent tool aliases back to the agent's authored tool names."""
    return {wire_name(t.name): t.name for t in request.tools if wire_name(t.name) != t.name}


class _ToolUseIdTracker:
    """Deterministic pairing between assistant `tool_use` and user `tool_result` IDs."""

    def __init__(self) -> None:
        self._mapped: dict[str, str] = {}
        self._pending_by_name: dict[str, list[str]] = {}
        self._pending_order: list[str] = []
        self._seq = 0

    def for_call(self, raw_id: str, tool_name: str) -> str:
        clean = raw_id.strip()
        if clean and _TOOL_ID_RE.fullmatch(clean):
            return clean
        if clean and clean in self._mapped:
            return self._mapped[clean]
        self._seq += 1
        assigned = f"toolu_hussh_{self._seq}"
        if clean:
            self._mapped[clean] = assigned
        else:
            if tool_name:
                self._pending_by_name.setdefault(tool_name, []).append(assigned)
            self._pending_order.append(assigned)
        return assigned

    def for_result(self, raw_id: str, tool_name: str) -> str:
        clean = raw_id.strip()
        if clean and _TOOL_ID_RE.fullmatch(clean):
            return clean
        if clean and clean in self._mapped:
            return self._mapped[clean]
        if tool_name and self._pending_by_name.get(tool_name):
            assigned = self._pending_by_name[tool_name].pop(0)
            if assigned in self._pending_order:
                self._pending_order.remove(assigned)
            return assigned
        if self._pending_order:
            assigned = self._pending_order.pop(0)
            for bucket in self._pending_by_name.values():
                if assigned in bucket:
                    bucket.remove(assigned)
                    break
            return assigned
        self._seq += 1
        assigned = f"toolu_hussh_{self._seq}"
        if clean:
            self._mapped[clean] = assigned
        return assigned


def _serialize_tool_result(result: Any) -> str:
    if result is None:
        return ""
    if isinstance(result, str):
        return result
    return tool_json(result)


def _append_message_blocks(
    messages: list[dict[str, Any]],
    role: str,
    blocks: list[dict[str, Any]],
) -> None:
    if not blocks:
        return
    if messages and messages[-1]["role"] == role:
        prev_content = messages[-1]["content"]
        if isinstance(prev_content, str):
            prev_blocks: list[dict[str, Any]] = (
                [{"type": "text", "text": prev_content}] if prev_content else []
            )
        else:
            prev_blocks = list(prev_content)
        # In `to_neutral_request`, a model turn with text + tool calls emits tool_use
        # entries first and the text entry immediately after. Keep narration text ahead
        # of tool_use blocks within the same assistant turn when coalescing.
        if (
            role == "assistant"
            and all(b.get("type") == "text" for b in blocks)
            and prev_blocks
            and all(b.get("type") == "tool_use" for b in prev_blocks)
        ):
            messages[-1]["content"] = blocks + prev_blocks
        else:
            messages[-1]["content"] = prev_blocks + blocks
        return

    if len(blocks) == 1 and blocks[0].get("type") == "text":
        messages.append({"role": role, "content": blocks[0]["text"]})
    else:
        messages.append({"role": role, "content": list(blocks)})


def _messages(request: NeutralRequest) -> list[dict[str, Any]]:
    tracker = _ToolUseIdTracker()
    messages: list[dict[str, Any]] = []
    for m in request.messages:
        if m.role == "assistant" and m.tool_name:
            blocks: list[dict[str, Any]] = []
            if m.text:
                blocks.append({"type": "text", "text": m.text})
            blocks.append(
                {
                    "type": "tool_use",
                    "id": tracker.for_call(m.tool_call_id, m.tool_name),
                    "name": wire_name(m.tool_name),
                    "input": dict(m.tool_arguments or {}),
                }
            )
            _append_message_blocks(messages, "assistant", blocks)
        elif m.role == "tool" and (m.tool_name or m.tool_call_id):
            result_blocks: list[dict[str, Any]] = [
                {
                    "type": "tool_result",
                    "tool_use_id": tracker.for_result(m.tool_call_id, m.tool_name),
                    "content": _serialize_tool_result(m.tool_result),
                }
            ]
            _append_message_blocks(messages, "user", result_blocks)
        elif m.text:
            mapped_role = "assistant" if m.role == "assistant" else "user"
            _append_message_blocks(messages, mapped_role, [{"type": "text", "text": m.text}])

    # Anthropic rejects conversations ending on an assistant turn (treated as prefill
    # and refused on Claude 4.6+) or empty message lists.
    if not messages:
        messages.append({"role": "user", "content": "."})
    elif messages[-1]["role"] == "assistant":
        messages.append(
            {
                "role": "user",
                "content": "Continue processing previous requests as instructed.",
            }
        )
    return messages


def _tools(tools: tuple[NeutralTool, ...]) -> list[dict[str, Any]]:
    return [
        {
            "name": wire_name(tool.name),
            "description": tool.description,
            "input_schema": tool.json_schema
            or tool.parameters
            or {"type": "object", "properties": {}},
        }
        for tool in tools
    ]


def _tool_fields(request: NeutralRequest) -> dict[str, Any]:
    choice = str(request.tool_choice or "auto").strip().lower()
    if choice == "none":
        return {}
    tools = request.tools
    if request.allowed_function_names:
        allowed = set(request.allowed_function_names)
        tools = tuple(t for t in tools if t.name in allowed)
    if not tools:
        return {}
    rendered = _tools(tools)
    if choice == "any":
        if len(rendered) == 1:
            tool_choice: dict[str, Any] = {"type": "tool", "name": rendered[0]["name"]}
        else:
            tool_choice = {"type": "any"}
        return {"tools": rendered, "tool_choice": tool_choice}
    return {"tools": rendered, "tool_choice": {"type": "auto"}}


def _usage(raw: Any) -> NormalizedUsage | None:
    if raw is None:
        return None
    uncached = int(getattr(raw, "input_tokens", 0) or 0)
    cache_read = int(getattr(raw, "cache_read_input_tokens", 0) or 0)
    cache_write = int(getattr(raw, "cache_creation_input_tokens", 0) or 0)
    output = int(getattr(raw, "output_tokens", 0) or 0)
    details = getattr(raw, "output_tokens_details", None)
    thinking = int(getattr(details, "thinking_tokens", 0) or 0)
    return NormalizedUsage(
        input_tokens=uncached + cache_read + cache_write,
        output_tokens=output,
        cached_input_tokens=cache_read,
        reasoning_tokens=thinking,
    )


@dataclass
class _StreamToolUseAccumulator:
    id: str = ""
    name: str = ""
    initial_input: dict[str, Any] | None = None
    json_parts: list[str] = field(default_factory=list)

    def to_call(self, aliases: dict[str, str]) -> NormalizedFunctionCall | None:
        if not self.name:
            return None
        joined = "".join(self.json_parts).strip()
        if joined:
            args = _parse_args(joined)
        elif isinstance(self.initial_input, dict):
            args = dict(self.initial_input)
        else:
            args = {}
        return NormalizedFunctionCall(
            name=aliases.get(self.name, self.name),
            args=args,
            id=self.id,
        )


def _extract_calls_from_blocks(
    blocks: Any, aliases: dict[str, str]
) -> tuple[NormalizedFunctionCall, ...]:
    calls: list[NormalizedFunctionCall] = []
    for block in blocks or ():
        if getattr(block, "type", None) != "tool_use":
            continue
        raw_name = str(getattr(block, "name", "") or "")
        if not raw_name:
            continue
        raw_input = getattr(block, "input", None)
        args = dict(raw_input) if isinstance(raw_input, dict) else _parse_args(raw_input)
        calls.append(
            NormalizedFunctionCall(
                name=aliases.get(raw_name, raw_name),
                args=args,
                id=str(getattr(block, "id", "") or ""),
            )
        )
    return tuple(calls)


class AnthropicTransport(ProviderTransport):
    provider = "anthropic"

    def __init__(
        self,
        api_key: str = "",
        *,
        base_url: str | None = ANTHROPIC_API_BASE_URL,
        http_client: Any = None,
        client: Any = None,
    ):
        # Imported lazily so the dependency is only required when Anthropic runs.
        from anthropic import AsyncAnthropic

        if client is None and not str(api_key or "").strip():
            raise ValueError("AnthropicTransport requires a non-empty API key")
        client_kwargs: dict[str, Any] = {"api_key": api_key}
        if base_url:
            client_kwargs["base_url"] = base_url
        if http_client is not None:
            client_kwargs["http_client"] = http_client
        self._client = client if client is not None else AsyncAnthropic(**client_kwargs)
        self._owns_client = client is None and http_client is None

    async def aclose(self) -> None:
        if self._owns_client:
            close_fn = getattr(self._client, "close", None)
            if callable(close_fn):
                result = close_fn()
                if hasattr(result, "__await__"):
                    await result

    def _request_kwargs(self, request: NeutralRequest, *, model: str) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "model": model,
            "max_tokens": request.max_output_tokens or _DEFAULT_MAX_TOKENS,
            "messages": _messages(request),
        }
        system_parts: list[str] = []
        if request.system_instruction:
            system_parts.append(request.system_instruction)
        if request.response_schema is not None:
            schema_json = json.dumps(request.response_schema, separators=(",", ":"))
            system_parts.append(
                "Respond with valid JSON only (no markdown fences) matching this JSON Schema: "
                + schema_json
            )
        if system_parts:
            kwargs["system"] = "\n\n".join(system_parts)
        if request.temperature is not None:
            kwargs["temperature"] = request.temperature
        elif request.top_p is not None:
            kwargs["top_p"] = request.top_p
        if request.stop_sequences:
            kwargs["stop_sequences"] = list(request.stop_sequences)
        kwargs.update(_tool_fields(request))
        return kwargs

    async def _generate(self, request: NeutralRequest, *, model: str) -> NormalizedResponse:
        message = await self._client.messages.create(**self._request_kwargs(request, model=model))
        aliases = _aliases(request)
        text_parts: list[str] = []
        for block in getattr(message, "content", None) or []:
            if getattr(block, "type", None) == "text":
                text = getattr(block, "text", None)
                if isinstance(text, str) and text:
                    text_parts.append(text)
        return NormalizedResponse(
            text="".join(text_parts),
            function_calls=_extract_calls_from_blocks(getattr(message, "content", None), aliases),
            model_version=str(getattr(message, "model", "") or ""),
            usage=_usage(getattr(message, "usage", None)),
        )

    async def _stream(
        self, request: NeutralRequest, *, model: str
    ) -> AsyncIterator[NormalizedChunk]:
        aliases = _aliases(request)
        async with self._client.messages.stream(
            **self._request_kwargs(request, model=model)
        ) as stream:
            if not hasattr(stream, "__aiter__"):
                # Backwards-compatible path for lightweight test fakes exposing only `text_stream`.
                text_stream = getattr(stream, "text_stream", None)
                if text_stream is not None:
                    async for text in text_stream:
                        if text:
                            yield NormalizedChunk(text=text)
                get_final = getattr(stream, "get_final_message", None)
                if callable(get_final):
                    final_msg = await get_final()
                    calls = _extract_calls_from_blocks(getattr(final_msg, "content", None), aliases)
                    final_usage = _usage(getattr(final_msg, "usage", None))
                    reported_model = str(getattr(final_msg, "model", "") or "")
                    if calls or final_usage is not None or reported_model:
                        yield NormalizedChunk(
                            function_calls=calls,
                            model_version=reported_model,
                            usage=final_usage,
                        )
                return

            tool_blocks: dict[int, _StreamToolUseAccumulator] = {}
            reported = ""
            uncached_input = 0
            cached_read = 0
            cache_write = 0
            output_tokens = 0
            thinking_tokens = 0
            saw_usage = False

            async for event in stream:
                kind = getattr(event, "type", "")
                if kind == "message_start":
                    msg = getattr(event, "message", None)
                    reported = reported or str(getattr(msg, "model", "") or "")
                    raw_usage = getattr(msg, "usage", None)
                    if raw_usage is not None:
                        saw_usage = True
                        uncached_input = int(getattr(raw_usage, "input_tokens", 0) or 0)
                        cached_read = int(getattr(raw_usage, "cache_read_input_tokens", 0) or 0)
                        cache_write = int(getattr(raw_usage, "cache_creation_input_tokens", 0) or 0)
                        output_tokens = int(getattr(raw_usage, "output_tokens", 0) or 0)
                        details = getattr(raw_usage, "output_tokens_details", None)
                        thinking_tokens = int(getattr(details, "thinking_tokens", 0) or 0)
                elif kind == "content_block_start":
                    block = getattr(event, "content_block", None)
                    idx = getattr(event, "index", len(tool_blocks))
                    btype = getattr(block, "type", "")
                    if btype == "tool_use":
                        raw_in = getattr(block, "input", None)
                        tool_blocks[int(idx)] = _StreamToolUseAccumulator(
                            id=str(getattr(block, "id", "") or ""),
                            name=str(getattr(block, "name", "") or ""),
                            initial_input=dict(raw_in)
                            if isinstance(raw_in, dict) and raw_in
                            else None,
                        )
                    elif btype == "text":
                        initial_text = getattr(block, "text", None)
                        if isinstance(initial_text, str) and initial_text:
                            yield NormalizedChunk(text=initial_text, model_version=reported)
                elif kind == "content_block_delta":
                    delta = getattr(event, "delta", None)
                    dtype = getattr(delta, "type", "")
                    if dtype == "text_delta":
                        text = getattr(delta, "text", None)
                        if isinstance(text, str) and text:
                            yield NormalizedChunk(text=text, model_version=reported)
                    elif dtype == "input_json_delta":
                        idx = int(getattr(event, "index", 0))
                        partial = getattr(delta, "partial_json", None)
                        if isinstance(partial, str) and partial:
                            acc = tool_blocks.setdefault(idx, _StreamToolUseAccumulator())
                            acc.json_parts.append(partial)
                elif kind == "message_delta":
                    raw_usage = getattr(event, "usage", None)
                    if raw_usage is not None:
                        saw_usage = True
                        out = getattr(raw_usage, "output_tokens", None)
                        if isinstance(out, int):
                            output_tokens = out
                        inp = getattr(raw_usage, "input_tokens", None)
                        if isinstance(inp, int):
                            uncached_input = inp
                        cread = getattr(raw_usage, "cache_read_input_tokens", None)
                        if isinstance(cread, int):
                            cached_read = cread
                        cwrite = getattr(raw_usage, "cache_creation_input_tokens", None)
                        if isinstance(cwrite, int):
                            cache_write = cwrite
                        details = getattr(raw_usage, "output_tokens_details", None)
                        think = getattr(details, "thinking_tokens", None)
                        if isinstance(think, int):
                            thinking_tokens = think

            assembled_calls = tuple(
                call
                for _, acc in sorted(tool_blocks.items())
                if (call := acc.to_call(aliases)) is not None
            )
            usage = (
                NormalizedUsage(
                    input_tokens=uncached_input + cached_read + cache_write,
                    output_tokens=output_tokens,
                    cached_input_tokens=cached_read,
                    reasoning_tokens=thinking_tokens,
                )
                if saw_usage
                else None
            )
            if assembled_calls or usage is not None or reported:
                yield NormalizedChunk(
                    function_calls=assembled_calls,
                    model_version=reported,
                    usage=usage,
                )


__all__ = ["ANTHROPIC_API_BASE_URL", "AnthropicTransport", "wire_name"]
