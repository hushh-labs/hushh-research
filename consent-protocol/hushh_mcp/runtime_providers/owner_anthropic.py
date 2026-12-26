# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""The person's own Anthropic key as their agent's model, pinned to api.anthropic.com.

Mirrors ``owner_openai`` so ``anthropic`` in mode ``byok`` runs One's ADK head on
ADK 2.15's official ``AnthropicLlm`` (streaming text, thinking, prompt-cache
breakpoints, and multi-tool ``tool_use`` / ``tool_result`` turns) while specialist
and probe callers using ``owner_model_client`` get ``AnthropicTransport`` over the
same pinned ``https://api.anthropic.com`` host.

Ambient ``ANTHROPIC_API_KEY`` and ``ANTHROPIC_BASE_URL`` environment variables are
never read or mutated: every invocation opens its own turn-bounded ``AsyncAnthropic``
client and closes its HTTP pool on completion, failure, or cancellation.
"""

from __future__ import annotations

import re
from collections.abc import AsyncGenerator
from contextlib import aclosing
from typing import Any

from google.adk.models.anthropic_llm import AnthropicLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types as genai_types
from pydantic import Field

from .anthropic_transport import ANTHROPIC_API_BASE_URL, AnthropicTransport
from .lifecycle import finish_owned_cleanup

OWNER_ANTHROPIC_PROVIDER = "anthropic"
OWNER_ANTHROPIC_MODE = "byok"
OWNER_ANTHROPIC_DEFAULT_MODEL = "claude-sonnet-4-5"

_MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")
_GEMINI_ALIASES = frozenset(
    {"default", "gemini-default", "active", "gemini-active", "claude", "claude-default"}
)


class OwnerAnthropicModeMismatch(ValueError):
    """``anthropic`` was asked for outside ``byok``, without a key, or with a bad model."""


def require_owner_anthropic_pair(
    *, runtime_provider: str, runtime_mode: str, credential: str | None
) -> str:
    """Admit strictly ``anthropic`` in ``byok`` with a key; refuse everything else."""
    provider = str(runtime_provider or "").strip().lower()
    mode = str(runtime_mode or "").strip()
    if provider != OWNER_ANTHROPIC_PROVIDER or mode != OWNER_ANTHROPIC_MODE:
        raise OwnerAnthropicModeMismatch(
            f"{OWNER_ANTHROPIC_PROVIDER} is served only in mode {OWNER_ANTHROPIC_MODE} on a pod"
        )
    key = str(credential or "").strip()
    if not key:
        raise OwnerAnthropicModeMismatch("the owner's Anthropic key is required")
    return key


def owner_anthropic_model(model: str | None) -> str:
    """The Claude model id to call; ``claude-sonnet-4-5`` when none was named."""
    raw = str(model or "").strip()
    clean = OWNER_ANTHROPIC_DEFAULT_MODEL if not raw or raw.lower() in _GEMINI_ALIASES else raw
    if not _MODEL_RE.fullmatch(clean):
        raise OwnerAnthropicModeMismatch("the Anthropic model id is invalid")
    return clean


def build_owner_anthropic_transport(
    *,
    runtime_provider: str,
    runtime_mode: str,
    credential: str | None,
    http_client: Any = None,
    client: Any = None,
) -> AnthropicTransport:
    """Native Anthropic transport on the owner's key, pinned to api.anthropic.com."""
    key = require_owner_anthropic_pair(
        runtime_provider=runtime_provider,
        runtime_mode=runtime_mode,
        credential=credential,
    )
    return AnthropicTransport(
        api_key=key,
        base_url=ANTHROPIC_API_BASE_URL,
        http_client=http_client,
        client=client,
    )


def _prepare_anthropic_llm_request(llm_request: LlmRequest, default_model: str) -> LlmRequest:
    """Adapt Gemini-authored ``GenerateContentConfig`` fields for ADK's ``AnthropicLlm``.

    Agent One attaches ``ThinkingConfig(thinking_level=LOW)`` (with ``thinking_budget=None``)
    for Gemini heads, whereas ADK's ``AnthropicLlm`` raises ``ValueError`` whenever
    ``ThinkingConfig`` is present with ``thinking_budget=None`` and warns on
    ``thinking_level``. Strip Gemini-only ``thinking_level`` and enterprise ``labels``
    on a shallow copy so caller requests are never mutated.
    """
    updates: dict[str, Any] = {}
    req_model = str(getattr(llm_request, "model", "") or "").strip()
    if not req_model or req_model.lower() in _GEMINI_ALIASES:
        updates["model"] = default_model

    config = getattr(llm_request, "config", None)
    if config is not None and callable(getattr(config, "model_copy", None)):
        cfg_updates: dict[str, Any] = {}
        if getattr(config, "labels", None) is not None:
            cfg_updates["labels"] = None
        tc = getattr(config, "thinking_config", None)
        if tc is not None:
            budget = getattr(tc, "thinking_budget", None)
            if budget is None:
                cfg_updates["thinking_config"] = None
            elif getattr(tc, "thinking_level", None) is not None:
                cfg_updates["thinking_config"] = genai_types.ThinkingConfig(
                    thinking_budget=budget,
                    include_thoughts=getattr(tc, "include_thoughts", None),
                )
        if cfg_updates:
            updates["config"] = config.model_copy(update=cfg_updates)

    if updates and callable(getattr(llm_request, "model_copy", None)):
        return llm_request.model_copy(update=updates)
    return llm_request


async def _aclose_anthropic_sdk_client(client: Any) -> None:
    close_fn = getattr(client, "close", None)
    if callable(close_fn):
        result = close_fn()
        if hasattr(result, "__await__"):
            await result


class OwnerAnthropicAdkModel(AnthropicLlm):
    """Turn-bounded official ADK ``AnthropicLlm`` pinned to ``https://api.anthropic.com``."""

    model: str = OWNER_ANTHROPIC_DEFAULT_MODEL
    provider: str = OWNER_ANTHROPIC_PROVIDER
    runtime_mode: str = OWNER_ANTHROPIC_MODE
    credential: str = Field(repr=False, exclude=True)
    base_url: str = ANTHROPIC_API_BASE_URL
    http_client: Any = Field(default=None, repr=False, exclude=True)

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        prepared = _prepare_anthropic_llm_request(llm_request, self.model)
        if self.client is not None:
            delegate = AnthropicLlm(
                model=self.model,
                max_tokens=self.max_tokens,
                client=self.client,
            )
            async with aclosing(
                delegate.generate_content_async(prepared, stream=stream)
            ) as responses:
                async for response in responses:
                    yield response
            return

        from anthropic import AsyncAnthropic

        client_kwargs: dict[str, Any] = {
            "api_key": self.credential,
            "base_url": self.base_url,
        }
        if self.http_client is not None:
            client_kwargs["http_client"] = self.http_client
        owned_client = AsyncAnthropic(**client_kwargs)
        delegate = AnthropicLlm(
            model=self.model,
            max_tokens=self.max_tokens,
            client=owned_client,
        )
        try:
            async with aclosing(
                delegate.generate_content_async(prepared, stream=stream)
            ) as responses:
                async for response in responses:
                    yield response
        finally:
            if self.http_client is None:
                await finish_owned_cleanup(_aclose_anthropic_sdk_client(owned_client))


def build_owner_anthropic_adk_model(
    model: str | None,
    *,
    mode: str,
    provider: str,
    api_key: str | None,
    http_client: Any = None,
    client: Any = None,
) -> OwnerAnthropicAdkModel:
    """One's ADK head on the owner's sealed Anthropic key."""
    key = require_owner_anthropic_pair(
        runtime_provider=provider,
        runtime_mode=mode,
        credential=api_key,
    )
    return OwnerAnthropicAdkModel(
        model=owner_anthropic_model(model),
        credential=key,
        base_url=ANTHROPIC_API_BASE_URL,
        http_client=http_client,
        client=client,
    )


__all__ = [
    "ANTHROPIC_API_BASE_URL",
    "OWNER_ANTHROPIC_DEFAULT_MODEL",
    "OWNER_ANTHROPIC_MODE",
    "OWNER_ANTHROPIC_PROVIDER",
    "OwnerAnthropicAdkModel",
    "OwnerAnthropicModeMismatch",
    "build_owner_anthropic_adk_model",
    "build_owner_anthropic_transport",
    "owner_anthropic_model",
    "require_owner_anthropic_pair",
]
