"""Shared runtime for manifest-owned, schema-constrained ADK genes.

Single-turn genes have no tools and receive one bounded prompt.  They use the
same runner, timeout and context rules as specialist turns so the repository
does not grow a second provider or retry implementation for small model calls.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Awaitable, Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
from typing import Any, TypeVar

from google.adk.agents import LlmAgent
from google.genai import types
from jsonschema import Draft202012Validator
from pydantic import BaseModel

from hushh_mcp.hushh_adk.manifest import AgentManifestV2, AgentModelConfig, AgentSubagentConfig
from hushh_mcp.hushh_adk.turn import run_specialist_adk_turn
from hushh_mcp.runtime_providers import build_managed_regional_gemini_adk_model
from hushh_mcp.runtime_providers.gemini_config import (
    build_generate_content_config,
    resolve_fleet_model_name,
    thinking_config_for,
)
from hushh_mcp.runtime_providers.json_schema import bind_validated_output_schema
from hushh_mcp.runtime_providers.json_schema import normalize_json_schema as _json_schema

Answer = TypeVar("Answer")
_SINGLE_TURN_REQUEST_LABELS: ContextVar[dict[str, str] | None] = ContextVar(
    "single_turn_request_labels", default=None
)


class SingleTurnDecodeError(ValueError):
    """An answer the gene could not use, with a content-free account of why.

    ``stage`` is a fixed label. ``keyword`` is the JSON-Schema rule that failed
    and ``path`` names schema-owned properties only, never model output, so an
    operator can see which field broke a contract without any email or answer
    text entering a log. ``str(error)`` stays the stable message callers match.
    """

    stage = "decode"

    def __init__(
        self,
        message: str,
        *,
        keyword: str | None = None,
        path: tuple[str, ...] = (),
        chars: int | None = None,
        closed: bool | None = None,
    ) -> None:
        super().__init__(message)
        self.keyword = keyword
        self.path = path
        self.chars = chars
        self.closed = closed


class SingleTurnInvalidJsonError(SingleTurnDecodeError):
    """The model returned text that cannot be decoded as JSON."""

    stage = "invalid_json"


class SingleTurnSchemaMismatchError(SingleTurnDecodeError):
    """The model returned JSON that breaks the gene's output schema."""

    stage = "schema_mismatch"


class SingleTurnEmptyResponseError(SingleTurnDecodeError):
    """The model returned no response text."""

    stage = "empty_response"


@contextmanager
def bind_single_turn_request_labels(labels: Mapping[str, str] | None) -> Iterator[None]:
    """Scope low-cardinality Vertex billing labels to one trusted operation."""
    token = _SINGLE_TURN_REQUEST_LABELS.set(dict(labels) if labels else None)
    try:
        yield
    finally:
        _SINGLE_TURN_REQUEST_LABELS.reset(token)


def _manifest_config(
    manifest_or_subagent: AgentManifestV2 | AgentSubagentConfig,
) -> AgentModelConfig:
    if isinstance(manifest_or_subagent, AgentManifestV2):
        return manifest_or_subagent.model_config_for_runtime()
    return manifest_or_subagent.model


def _manifest_instruction(manifest_or_subagent: AgentManifestV2 | AgentSubagentConfig) -> str:
    instruction = str(manifest_or_subagent.system_instruction or "").strip()
    if not instruction:
        raise ValueError("single-turn agent instruction is required")
    return instruction


def single_turn_processing_scope(agent_id: str) -> str | None:
    """Bind authored gene families to their existing managed text profile."""
    if agent_id == "agent_documents" or agent_id.startswith("agent_documents_"):
        return "drive_document_requests"
    if agent_id in {"one_conversation_title", "one_portfolio_review"} or agent_id.startswith(
        "agent_portfolio_import_"
    ):
        return "one_text_chat"
    return None


class _FreeJson:
    """Marks a caller that wants a JSON object back without a constrained response schema."""

    def __repr__(self) -> str:
        return "FREE_JSON"


# A response schema makes the model deliberate longer about the shape of its answer. A caller whose
# answer is short and fully validated by its own code can opt out: the model still answers in JSON
# (the MIME type stays application/json), and the runner decodes it as an object, so a malformed or
# non-object answer is refused exactly as before. Never the default.
FREE_JSON = _FreeJson()


def build_single_turn_agent(
    manifest_or_subagent: AgentManifestV2 | AgentSubagentConfig,
    *,
    output_schema: Any,
    model: Any | None = None,
) -> LlmAgent:
    """Build one manifest-owned ADK gene with a bounded structured response."""

    if output_schema is None:
        raise ValueError("single-turn output_schema is required")
    config = _manifest_config(manifest_or_subagent)
    configured_model = resolve_fleet_model_name(config.name)
    agent_id = str(getattr(manifest_or_subagent, "id", "single_turn") or "single_turn")
    # Authored identities own this scope; model output never selects it.
    processing_scope = single_turn_processing_scope(agent_id)
    from hushh_mcp.managed_ai_config import load_scoped_text_policy

    policy = load_scoped_text_policy(processing_scope) if processing_scope else None
    # Scoped profiles own provider selection; Vertex retains regional failover.
    # Azure failures do not silently switch this turn to Vertex.
    if model is not None:
        resolved = model
    elif processing_scope is not None:
        resolved = build_managed_regional_gemini_adk_model(
            configured_model, processing_scope=processing_scope
        )
    else:
        resolved = build_managed_regional_gemini_adk_model(configured_model)
    model_name = resolved if isinstance(resolved, str) else str(getattr(resolved, "model", ""))
    if not model_name:
        model_name = config.name
    # ADK 2.9 requires a chat/task root for Runner execution.  The manifest's
    # single_turn declaration remains the product contract; this supported
    # runtime mode still creates a fresh session for every invocation.
    generation_options: dict[str, Any] = {
        "response_mime_type": "application/json",
        "automatic_function_calling": types.AutomaticFunctionCallingConfig(disable=True),
        "max_output_tokens": policy["max_output_tokens"]
        if policy is not None and processing_scope == "drive_document_requests"
        else manifest_or_subagent.performance.max_output_tokens,
        "thinking_config": thinking_config_for(
            model_name,
            policy["thinking_level"] if policy is not None else config.thinking_level,
            types,
        ),
    }
    request_labels = _SINGLE_TURN_REQUEST_LABELS.get()
    if request_labels:
        generation_options["labels"] = dict(request_labels)
    agent = LlmAgent(
        name=agent_id.replace("-", "_").replace(".", "_"),
        description=str(getattr(manifest_or_subagent, "description", "Single-turn gene")),
        instruction=_manifest_instruction(manifest_or_subagent),
        model=resolved,
        mode="chat",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        tools=[],
        output_schema=None if output_schema is FREE_JSON else output_schema,
        generate_content_config=build_generate_content_config(
            types,
            model_name,
            **generation_options,
        ),
    )
    return agent


def _prompt_text(prompt_parts: str | Sequence[Any]) -> str:
    if isinstance(prompt_parts, str):
        prompt = prompt_parts.strip()
    else:
        values = []
        for part in prompt_parts:
            text = str(part or "").strip()
            if text:
                values.append(text)
        prompt = "\n\n".join(values).strip()
    if not prompt:
        raise ValueError("single-turn prompt is required")
    return prompt


def _first_schema_failure(validator: Draft202012Validator, value: dict[str, Any]) -> dict[str, Any]:
    """Name the first broken rule and property without reading any value."""

    error = next(
        iter(sorted(validator.iter_errors(value), key=lambda item: list(item.absolute_path))), None
    )
    if error is None:
        return {}
    path = tuple(part for part in error.absolute_path if isinstance(part, str))
    if error.validator == "required" and isinstance(error.validator_value, list):
        missing = [name for name in error.validator_value if name not in error.instance]
        if missing:
            path = (*path, str(missing[0]))
    return {"keyword": str(error.validator), "path": path}


def _strip_json_code_fence(text: str) -> str:
    stripped = text.strip()
    if not stripped.startswith("```"):
        return stripped
    first_newline = stripped.find("\n")
    if first_newline < 0 or not stripped.endswith("```"):
        return stripped
    inner = stripped[first_newline + 1 : -3].strip()
    return inner if inner else stripped


def _decode(text: str, schema: Any) -> Any:
    try:
        value = json.loads(text)
    except json.JSONDecodeError as error:
        unwrapped = _strip_json_code_fence(text)
        try:
            if unwrapped == text.strip():
                raise error
            value = json.loads(unwrapped)
        except json.JSONDecodeError:
            # An answer that stops mid-object was cut off, not mis-shaped.
            raise SingleTurnInvalidJsonError(
                "single-turn agent returned invalid JSON",
                chars=len(text),
                closed=text.rstrip().endswith(("}", "]")),
            ) from error
    if isinstance(schema, type) and issubclass(schema, BaseModel):
        return schema.model_validate(value)
    if not isinstance(value, dict):
        raise ValueError("single-turn agent returned a non-object response")
    if isinstance(schema, types.Schema):
        schema = schema.model_dump(exclude_none=True, by_alias=True)
    if isinstance(schema, dict):
        validator = Draft202012Validator(_json_schema(schema))
        if not validator.is_valid(value):
            raise SingleTurnSchemaMismatchError(
                "single-turn response does not match output schema",
                **_first_schema_failure(validator, value),
            )
    return value


async def run_single_turn(
    agent: LlmAgent,
    *,
    prompt_parts: str | Sequence[Any],
    user_id: str,
    consent_token: str,
    thinking_level: str | None = None,
    timeout_seconds: float | None = None,
    message_content: types.Content | None = None,
    free_json: bool = False,
    on_partial_text: Callable[[str], None] | None = None,
) -> Any:
    """Run one schema-constrained gene and return its validated result.

    ``thinking_level`` is accepted for callers that select a phase-level policy;
    manifest-authored configuration remains authoritative for the built agent.
    A caller cannot use this parameter to widen the response or call budget.
    """

    _ = thinking_level
    schema = deepcopy(agent.output_schema)
    if schema is None:
        if not free_json:
            raise ValueError("single-turn agent requires an output schema")
        schema = dict  # any JSON object; the caller validates its own fields
    elif free_json:
        raise ValueError("free_json cannot be combined with an output schema")
    total_timeout = 90.0 if timeout_seconds is None else float(timeout_seconds)
    if total_timeout <= 0:
        raise ValueError("single-turn timeout must be positive")
    event_timeout = total_timeout
    if message_content is not None:
        if not isinstance(message_content, types.Content) or not message_content.parts:
            raise ValueError("single-turn message_content must contain parts")
        message: str | types.Content = message_content
    else:
        message = _prompt_text(prompt_parts)
    with bind_validated_output_schema(schema):
        turn = await run_specialist_adk_turn(
            agent=agent,
            app_name=f"hushh_single_turn_{agent.name}",
            user_id=user_id,
            consent_token=consent_token,
            message=message,
            max_llm_calls=1,
            first_event_timeout_s=event_timeout,
            between_event_timeout_s=event_timeout,
            total_timeout_s=total_timeout,
            **({"on_partial_text": on_partial_text} if on_partial_text else {}),
        )
        text = turn.final_text.strip()
        if not text:
            raise SingleTurnEmptyResponseError("single-turn agent returned an empty response")
        return _decode(text, schema)


def decode_single_turn_output(text: str, schema: Any) -> Any:
    """Decode and validate a gene's answer against its output schema."""
    return _decode(text, schema)


async def first_answer(
    call: Callable[[float], Awaitable[Answer]], *, seconds: float, second_after: float
) -> Answer:
    """The first good answer of at most two calls inside one deadline.

    ``call`` receives the seconds it may take. The second starts when the first is slow or
    failed. Only for a gene, which has no tools: asking it again changes nothing.
    """
    started = time.monotonic()
    calls = [asyncio.ensure_future(call(seconds))]
    try:
        await asyncio.wait(calls, timeout=second_after)
        if not calls[0].done() or calls[0].exception() is not None:
            calls.append(
                asyncio.ensure_future(call(max(1.0, seconds - (time.monotonic() - started))))
            )
        failure: Exception | None = None
        for answer in asyncio.as_completed(calls):
            try:
                return await answer
            except Exception as error:  # noqa: BLE001 - the other call may still answer
                failure = error
        raise failure or RuntimeError("no answer")
    finally:
        for one in calls:
            one.cancel()


__all__ = [
    "FREE_JSON",
    "bind_single_turn_request_labels",
    "build_single_turn_agent",
    "decode_single_turn_output",
    "first_answer",
    "run_single_turn",
]
