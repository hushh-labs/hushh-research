"""Managed UAT text transport with no information or action authority.
Retries repeat only unobserved model calls, never a Runner or its tools.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from typing import Any, Literal, TypedDict, cast

from google.adk.agents import LlmAgent
from pydantic import Field, model_validator

from hushh_mcp.managed_ai_config import (
    load_drive_text_policy,
    load_private_drive_text_policy,
    load_pwm_policy,
    load_scoped_text_policy,
    profile_hash,
    text_policy_generation,
)
from hushh_mcp.runtime_providers.azure_adk import AzureOpenAIAdkModel
from hushh_mcp.runtime_providers.managed_text_attempt import fallback_reason as fallback_reason
from hushh_mcp.runtime_providers.managed_text_attempt import record_text_fallback

logger = logging.getLogger(__name__)
TEXT_SCOPES = frozenset({"one_text_chat", "drive_document_requests"})
ONE_TOOL_FIRST_OUTPUT_SECONDS = 30.0
ONE_NATIVE_FIRST_OUTPUT_SECONDS = 60.0
# How long One waits on a silent first attempt before its one safe retry. In 631 measured
# steps, 99% finished whole within 13 seconds, so 15 silent seconds means a stuck call.
ONE_SILENT_ATTEMPT_SECONDS = 15.0
ManagedProvider = Literal["azure_openai", "vertex"]


class ManagedTextReceipt(TypedDict):
    ready: Literal[True]
    provider: ManagedProvider
    model: str
    location: str


def _scoped_policy(scope: str) -> dict | None:
    return (
        load_drive_text_policy()
        if scope == "drive_document_requests"
        else load_scoped_text_policy(scope)
    )


def managed_text_policy(*, scope: str = "one_text_chat") -> dict | None:
    if scope not in TEXT_SCOPES:
        raise ValueError("Unsupported managed text processing scope")
    environment = (
        os.getenv("HUSHH_DEPLOY_ENV", "").strip() or os.getenv("ENVIRONMENT", "").strip()
    ).lower()
    if environment != "uat":
        return None
    policy = load_private_drive_text_policy()
    if not policy["enabled"]:
        raise ValueError("UAT managed text processing policy is disabled")
    from hushh_mcp.managed_ai_config import selected_managed_provider

    selected = selected_managed_provider()
    scoped = _scoped_policy(scope)
    if scoped is not None:
        return {
            **policy,
            "version": scoped["version"],
            "selected_provider": scoped["provider"],
            "generation": text_policy_generation(policy, scoped["provider"], scoped),
        }
    if selected not in {policy["provider"], policy["alternate_provider"]}:
        raise ValueError("Invalid UAT managed text provider")
    return {
        **policy,
        "selected_provider": selected,
        "generation": text_policy_generation(policy, selected, None),
    }


class ManagedTextAuthorityError(PermissionError):
    """Current invocation/information authority failed; never provider failover."""


class ManagedPrimaryTextModel(AzureOpenAIAdkModel):
    """One provider attempt at a time; never replay observed output or tools."""

    fallback_model: Any = Field(default=None, exclude=True, repr=False)
    fallback_factory: Callable[[], Any] | None = Field(default=None, exclude=True, repr=False)
    primary_provider: Literal["azure_openai", "vertex"] = "azure_openai"
    allow_fallback: bool = True
    completion_observer: Callable[[dict[str, str]], None] | None = Field(
        default=None, exclude=True, repr=False
    )
    response_observer: Callable[[Any], Awaitable[None]] | None = Field(
        default=None, exclude=True, repr=False
    )
    policy_generation: str
    processing_scope: str
    runtime_binding: Any = Field(default=None, exclude=True, repr=False)
    processing_fingerprint: str | None = None
    vertex_thinking_level: Literal["low", "high"] | None = None
    vertex_max_output_tokens: int | None = None
    retry_vertex_timeout: bool = False
    primary_seconds: float = Field(default=30, gt=0, le=60)
    fallback_seconds: float = Field(default=20, gt=0, le=30)

    @model_validator(mode="after")
    def _validate_primary_budget(self) -> ManagedPrimaryTextModel:
        if self.primary_provider == "azure_openai" and self.primary_seconds > 40:
            raise ValueError("Managed Azure first-output budget must be at most 40 seconds")
        return self

    def _searches_natively(self, request) -> bool:
        return bool(
            self.allow_web_search
            and request.config is not None
            and any(
                getattr(tool, "google_search", None) is not None
                for tool in request.config.tools or []
            )
        )

    def _first_attempt_seconds(self, request) -> float:
        """The first attempt's share of the wait. Only a native search is silent for long."""
        half = self.primary_seconds / 2
        return half if self._searches_natively(request) else min(half, ONE_SILENT_ATTEMPT_SECONDS)

    def _primary_timeout(self, request) -> float:
        if self.processing_scope != "one_text_chat":
            return self.primary_seconds
        latest = request.contents[-1] if request.contents else None
        continuation = (
            latest is not None
            and latest.role == "user"
            and any(part.function_response is not None for part in latest.parts or [])
        )
        native_search = self._searches_natively(request)
        if self.primary_provider == "vertex" and (native_search or continuation):
            return ONE_NATIVE_FIRST_OUTPUT_SECONDS
        # Native search can be silent while searching. A tool response starts a
        # new model call, but is already inside the user's bounded active turn.
        return (
            ONE_TOOL_FIRST_OUTPUT_SECONDS if continuation or native_search else self.primary_seconds
        )

    async def _require_current(self):
        if self.runtime_binding is not None:
            try:
                self.runtime_binding.require_current()
            except RuntimeError as error:
                if str(error) == "Managed Azure processor selection changed":
                    raise ManagedTextAuthorityError(
                        "Managed Azure processing policy changed"
                    ) from None
                raise
        policy = managed_text_policy(scope=self.processing_scope)
        if policy is None or policy["generation"] != self.policy_generation:
            raise ManagedTextAuthorityError("UAT managed text processing policy changed")
        if self.processing_fingerprint is not None and (
            managed_text_binding(scope=self.processing_scope)["config_fingerprint"]
            != self.processing_fingerprint
        ):
            raise ManagedTextAuthorityError("Managed text model configuration changed")
        if self.require_current is not None:
            try:
                await self.require_current()
            except ManagedTextAuthorityError:
                raise
            except PermissionError:
                raise ManagedTextAuthorityError(
                    "Text invocation authority validation failed"
                ) from None

    async def _observe_response(self, response, *, stream, deadline, observed, require_each=False):
        terminal = (
            response.partial is not True
            and not response.error_code
            and response.interrupted is not True
        )
        if require_each or not observed or terminal:
            await self._require_current()
        if (stream or self.response_observer is not None) and not observed:
            deadline.reschedule(asyncio.get_running_loop().time() + 60)
        if self.response_observer is not None:
            await self.response_observer(response)
        # AgentTool keeps its unary final result; genuine partials use its observer.
        publish = not (self.response_observer is not None and response.partial and not stream)
        return terminal, publish

    async def generate_content_async(self, llm_request, stream=False):
        current = self._require_current
        if self.require_current is None:
            raise ManagedTextAuthorityError("Managed text model requires invocation authority")
        await current()
        providers = (
            ("azure_openai", "vertex")
            if self.primary_provider == "azure_openai"
            else ("vertex", "azure_openai")
        )
        # Only an unobserved model call may move to the declared alternate.
        # Responses include function calls, so tools and partial answers cannot replay.
        retry_vertex = (
            self.retry_vertex_timeout
            and self.primary_provider == "vertex"
            and not self.allow_fallback
        )
        loop = asyncio.get_running_loop()
        first_output_deadline = None
        if retry_vertex:
            providers = ("vertex", "vertex")
            first_output_deadline = loop.time() + self.primary_seconds
        elif not self.allow_fallback:
            providers = providers[:1]
        fallback = None
        for index, provider in enumerate(providers):
            from hushh_mcp.runtime_providers.managed_text_attempt import prepare_text_attempt

            received = observed = completed = False
            source, model_name, location, seconds, owned_vertex = await prepare_text_attempt(
                self, llm_request, provider, index, current, stream
            )
            attempt_deadline = first_output_deadline
            if attempt_deadline is not None:
                if not index:
                    attempt_deadline = min(
                        attempt_deadline, loop.time() + self._first_attempt_seconds(llm_request)
                    )
                seconds = attempt_deadline - loop.time()
            logger.info(
                "managed_text.selection scope=%s policy=%s provider=%s attempt=%s first_output_budget_ms=%s",
                self.processing_scope,
                self.policy_generation,
                provider,
                index + 1,
                max(0, int(seconds * 1000)),
            )
            try:
                if seconds <= 0:
                    raise TimeoutError("Managed model first-output budget exhausted")
                if index and first_output_deadline is None:
                    await current()
                timeout = (
                    asyncio.timeout_at(attempt_deadline)
                    if attempt_deadline is not None
                    else asyncio.timeout(seconds)
                )
                async with timeout as deadline:
                    if index and first_output_deadline is not None:
                        await current()
                    async with aclosing(source) as responses:
                        async for response in responses:
                            if not received and first_output_deadline is not None:
                                # A response ends the shorter wait for the first chunk.
                                deadline.reschedule(first_output_deadline)
                            received = True
                            terminal, publish = await self._observe_response(
                                response,
                                stream=stream,
                                deadline=deadline,
                                observed=observed,
                                require_each=provider == "vertex",
                            )
                            observed = True
                            completed = completed or terminal
                            if publish:
                                yield response
                if not completed:
                    raise ValueError("Managed model call did not complete")
                if self.completion_observer is not None:
                    self.completion_observer(
                        {
                            "provider": provider,
                            "model": model_name,
                            "location": location,
                            **(
                                {"fallback_reason": fallback, "attempt": str(index + 1)}
                                if fallback is not None
                                else {}
                            ),
                        }
                    )
                logger.info(
                    "managed_text.outcome scope=%s provider=%s status=completed",
                    self.processing_scope,
                    provider,
                )
                return
            except Exception as error:
                reason = fallback_reason(error)
                logger.info(
                    "managed_text.attempt scope=%s provider=%s status=failed reason=%s error_type=%s observed=%s received=%s",
                    self.processing_scope,
                    provider,
                    reason or "non_retryable",
                    type(error).__name__,
                    observed,
                    received,
                )
                if observed or reason is None or index or len(providers) == 1:
                    raise
                if first_output_deadline is not None:
                    # A response awaiting owner revalidation must also fence retries.
                    if received or reason != "timeout" or loop.time() >= first_output_deadline:
                        raise
                    from hushh_mcp.one_adk.queued_input import current_run

                    active = current_run()
                    logger.info(
                        "managed_text.retry scope=%s provider=%s reason=timeout attempt=2 run=%s",
                        self.processing_scope,
                        provider,
                        active.run_id[:8] if active is not None else "unbound",
                    )
                else:
                    fallback = reason
                    record_text_fallback(self.processing_scope, provider, providers[1], reason)
            finally:
                if owned_vertex is not None:
                    from hushh_mcp.runtime_providers.lifecycle import close_owned_adk_model

                    await close_owned_adk_model(owned_vertex)


def build_managed_text_model(
    *,
    scope: str,
    require_current: Callable[[], Awaitable[None]] | None = None,
    provider: Literal["azure_openai", "vertex"] | None = None,
    completion_observer: Callable[[dict[str, str]], None] | None = None,
):
    """Reuse the configured transport; model choice grants no information authority."""
    if scope not in TEXT_SCOPES:
        raise ValueError("Unsupported managed text processing scope")
    policy = managed_text_policy(scope=scope)
    if policy is None:
        raise ValueError("Managed Azure text policy is UAT only")
    from hushh_mcp.runtime_providers.factory import ManagedGeminiRuntimeBinding
    from hushh_mcp.runtime_providers.gemini_config import resolve_fleet_model_name
    from hushh_mcp.runtime_providers.managed_azure import ManagedAzureBinding, _credential_supplier

    config = load_pwm_policy(environment="uat", provider="azure_openai")["azure"]
    scoped = _scoped_policy(scope)
    vertex_model = (
        str(scoped["model"]) if scoped is not None else resolve_fleet_model_name("gemini-default")
    )

    def fallback():
        # Explicit Vertex transport: the default managed factory may now select
        # Azure, which must never masquerade as the alternate provider.
        return ManagedGeminiRuntimeBinding.from_environment().build_adk_model(vertex_model)

    selected = provider or policy["selected_provider"]
    if selected not in {"azure_openai", "vertex"}:
        raise ValueError("Invalid UAT managed text provider")
    chat = scope == "one_text_chat"
    azure_chat = chat and selected == "azure_openai"
    binding = ManagedAzureBinding.from_environment() if azure_chat else None
    if azure_chat and binding is None:
        raise ValueError("One chat requires the managed Azure processor")

    def azure_unavailable():
        raise ManagedTextAuthorityError("Vertex text cannot acquire Azure credentials")

    return ManagedPrimaryTextModel(
        model=vertex_model if selected == "vertex" else config["primary_deployment"],
        endpoint=config["primary_endpoint"],
        token_supplier=azure_unavailable
        if selected == "vertex"
        else _credential_supplier(config["tenant_id"], config["client_id"]),
        require_current=require_current,
        fallback_factory=fallback,
        allow_fallback=(not chat or azure_chat) and scoped is None,
        primary_provider=cast(ManagedProvider, selected),
        completion_observer=completion_observer,
        policy_generation=policy["generation"],
        processing_scope=scope,
        runtime_binding=binding,
        processing_fingerprint=managed_text_binding(scope=scope)["config_fingerprint"]
        if chat or scoped is not None
        else None,
        vertex_thinking_level=scoped["thinking_level"] if scoped is not None else None,
        vertex_max_output_tokens=scoped["max_output_tokens"] if scoped is not None else None,
        # The outer first-output budget is independent of the SDK's read-idle
        # budget after output starts. Never kill a healthy stream at 10 seconds.
        timeout_seconds=60 if chat or scoped is not None else 30,
        # Native Gemini may complete a unary tool-selection call before its
        # first event; give it the same bounded window as native Search.
        primary_seconds=10
        if azure_chat
        else 30
        if selected == "azure_openai"
        else ONE_NATIVE_FIRST_OUTPUT_SECONDS
        if chat or scoped is not None
        else 30,
        fallback_seconds=8 if chat else 20,
        default_reasoning_effort="minimal" if chat else None,
    )


def one_chat_root_model(model: Any) -> Any:
    """Select only One's root; specialist and ordinary Search models stay intact."""
    if not isinstance(model, ManagedPrimaryTextModel) or model.processing_scope != "one_text_chat":
        return model
    if model.primary_provider == "vertex" and not model.allow_fallback:
        return model.model_copy(update={"retry_vertex_timeout": True})
    binding = model.runtime_binding
    if binding is None:
        return model
    binding.require_current()
    descriptor = binding.capabilities.get("one_text_root")
    if descriptor is None:
        return model
    return model.model_copy(
        update={
            "model": descriptor["deployment"],
            "default_reasoning_effort": descriptor["reasoning_effort"],
            "text_verbosity": descriptor["text_verbosity"],
        }
    )


async def probe_managed_text_model(
    *,
    scope: str,
    provider: Literal["azure_openai", "vertex"] | None = None,
    allow_fallback: bool = True,
) -> ManagedTextReceipt:
    """Synthetic text only. This proves a transport, never owner access or tools."""
    import json

    from google.adk.models.llm_request import LlmRequest
    from google.genai import types

    async def synthetic_authority():
        return None  # No owner information, history, tools, or persistence is admitted.

    completed: list[dict[str, str]] = []
    model = build_managed_text_model(
        scope=scope,
        require_current=synthetic_authority,
        provider=provider,
        completion_observer=completed.append,
    )
    model = model.model_copy(update={"allow_fallback": allow_fallback and model.allow_fallback})
    if scope == "one_text_chat":
        model = one_chat_root_model(model)
    request = LlmRequest(
        model=model.model,
        contents=[
            types.Content(role="user", parts=[types.Part(text='Return exactly {"ready":true}.')])
        ],
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_json_schema={
                "type": "object",
                "properties": {"ready": {"type": "boolean"}},
                "required": ["ready"],
                "additionalProperties": False,
            },
            max_output_tokens=model.vertex_max_output_tokens
            if model.primary_provider == "vertex" and model.vertex_max_output_tokens is not None
            else 256,
            thinking_config=types.ThinkingConfig(thinking_level=types.ThinkingLevel.LOW),
        ),
    )
    results = [item async for item in model.generate_content_async(request)]
    answer = "".join(
        part.text or ""
        for item in results
        for part in (item.content.parts if item.content else [])
        if not part.thought
    )
    value = json.loads(answer)
    if (
        not isinstance(value, dict)
        or set(value) != {"ready"}
        or value["ready"] is not True
        or len(completed) != 1
        or (provider is not None and not allow_fallback and completed[0]["provider"] != provider)
    ):
        raise RuntimeError("Managed text provider did not complete its structured contract")
    return {
        "ready": True,
        "provider": cast(ManagedProvider, completed[0]["provider"]),
        "model": completed[0]["model"],
        "location": completed[0]["location"],
    }


def scoped_vertex_text_binding(scoped: dict, generation: str) -> dict:
    from hushh_mcp.runtime_providers import ManagedGeminiRuntimeBinding

    binding = ManagedGeminiRuntimeBinding.from_environment()
    return {
        "provider": "gemini",
        "deployment": scoped["model"],
        "config_fingerprint": profile_hash(
            {"policy": scoped, "project": binding.project, "locations": binding.locations}
        ),
        "approval_generation": generation,
        "authorization_basis": "uat_policy",
    }


def managed_text_binding(*, scope: str = "drive_document_requests") -> dict:
    policy = managed_text_policy(scope=scope)
    if policy is None:
        raise ValueError("Managed text binding is UAT only")
    scoped = _scoped_policy(scope)
    if scoped is not None:
        return scoped_vertex_text_binding(scoped, policy["generation"])
    config = load_pwm_policy(environment="uat", provider="azure_openai")["azure"]
    provider = policy["selected_provider"]
    deployment = config["primary_deployment"]
    fingerprint = profile_hash(config)
    if provider == "azure_openai" and scope == "one_text_chat":
        from hushh_mcp.managed_ai_config import load_managed_runtime_policy

        runtime = load_managed_runtime_policy()
        root = runtime["azure"].get("one_text_root") if runtime else None
        if root is not None:
            deployment = root["deployment"]
            fingerprint = profile_hash({"azure": config, "one_text_root": root})
    if provider == "vertex":
        from hushh_mcp.runtime_providers import ManagedGeminiRuntimeBinding
        from hushh_mcp.runtime_providers.gemini_config import resolve_fleet_model_name

        binding = ManagedGeminiRuntimeBinding.from_environment()
        deployment = resolve_fleet_model_name("gemini-default")
        fingerprint = profile_hash(
            {
                "azure": config,
                "vertex_project": binding.project,
                "vertex_location": binding.primary_location,
                "vertex_model": deployment,
            }
        )
    return {
        "provider": "gemini" if provider == "vertex" else provider,
        "deployment": deployment,
        "config_fingerprint": fingerprint,
        "approval_generation": policy["generation"],
        "authorization_basis": "uat_policy",
    }


class ManagedTextAgent(LlmAgent):
    """Bind current owner authority without mutating a process-wide ADK app."""

    async def canonical_model_async(self, ctx):
        model = self.canonical_model
        if not isinstance(model, ManagedPrimaryTextModel):
            return model
        from hushh_mcp.adk_bridge.delegation import validate_first_party_owner_token
        from hushh_mcp.one_adk.request_secrets import resolve_request_secret

        owner = ctx.state.get("hussh:user_id")
        token = resolve_request_secret(ctx.state.get("hussh:consent_token"))

        async def current():
            if self.name == "one_intro":
                # This separate pre-vault agent receives no protected history/tools.
                return
            if (
                not owner
                or not token
                or await validate_first_party_owner_token(owner, token, report_unavailable=True)
                is None
            ):
                raise ManagedTextAuthorityError("Current owner invocation authority ended")

        return model.model_copy(
            update={
                "require_current": current,
                "call_role": "root"
                if self.name in {"one", "one_intro"}
                else "search"
                if self.name == "google_search"
                else "specialist",
            }
        )


def managed_text_agent(**kwargs) -> LlmAgent:
    agent_type = (
        ManagedTextAgent if isinstance(kwargs.get("model"), ManagedPrimaryTextModel) else LlmAgent
    )
    return agent_type(**kwargs)
