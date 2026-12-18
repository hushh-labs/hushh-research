"""ADK-native batched receipt extractor runner with per-batch isolation and pooling.

Uses google-adk 2.15.0 primitives (``SequentialAgent``, ``ParallelAgent``,
``LlmAgent(mode="single_turn")``, ``BasePlugin``, ``App``, ``Runner``) from
``google.adk.agents`` without importing ``google.adk.workflow`` or any agent module.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import os
import uuid
from collections import OrderedDict
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any

from google.adk.agents import LlmAgent, ParallelAgent, SequentialAgent
from google.adk.agents.context_cache_config import ContextCacheConfig
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.apps import App
from google.adk.models.google_llm import Gemini
from google.adk.models.llm_response import LlmResponse
from google.adk.plugins.base_plugin import BasePlugin
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

from hushh_mcp.hushh_adk.context import HushhContext
from hushh_mcp.hushh_adk.events import bounded_adk_events
from hushh_mcp.hushh_adk.manifest import AgentSubagentConfig
from hushh_mcp.hushh_adk.product_activity import product_activity_plugins
from hushh_mcp.hushh_adk.single_turn import (
    SingleTurnDecodeError,
    SingleTurnEmptyResponseError,
    _decode,
)
from hushh_mcp.hushh_adk.telemetry import private_telemetry
from hushh_mcp.hushh_adk.turn import SpecialistAdkCallLimitError, _close_runner
from hushh_mcp.operons.mail.receipt_fencing import (
    BatchBranchResult,
    batch_extractor_enabled,
    build_batch_prompt,
    receipt_batch_size,
    scope_model_input,
    split_candidate_batches,
    validate_and_unscope_batch,
)
from hushh_mcp.operons.mail.receipt_grounding_plugin import ReceiptGroundingPlugin
from hushh_mcp.operons.mail.receipt_preparse_agent import ReceiptPreparseAgent
from hushh_mcp.operons.mail.receipt_reconciler import ReceiptFallbackGateAgent
from hushh_mcp.operons.mail.receipt_telemetry_plugin import ReceiptTelemetryPlugin
from hushh_mcp.runtime_providers import build_managed_regional_gemini_adk_model
from hushh_mcp.runtime_providers.gemini_config import (
    build_generate_content_config,
    resolve_fleet_model_name,
    thinking_config_for,
)
from hushh_mcp.runtime_providers.json_schema import bind_validated_output_schema

_logger = logging.getLogger(__name__)
_MAX_PARALLEL_BATCHES = 3
_POOL_MAX_SIZE = 8
_MAX_ACTIVE_INVOCATIONS = 512
_APP_ACCEPTS_CONTEXT_CACHE = "context_cache_config" in inspect.signature(App).parameters


def receipt_context_cache_config(model: Any) -> ContextCacheConfig | None:
    """Enable ADK context caching strictly where the transport supports /cachedContents."""
    if not _APP_ACCEPTS_CONTEXT_CACHE:
        return None
    if os.getenv("HUSHH_ADK_CONTEXT_CACHE_DISABLED", "").strip().lower() in {"1", "true", "yes"}:
        return None
    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("HUSHH_ADK_CONTEXT_CACHE_FORCE_TEST") != "1":
        return None
    from hushh_mcp.runtime_settings import pod_sentinel_model_enabled

    if pod_sentinel_model_enabled() and os.getenv("SENTINEL_CONTEXT_CACHE_ENABLED") != "1":
        return None
    supports_gemini_cache = (isinstance(model, str) and model.startswith("gemini-")) or (
        type(model) is Gemini and not getattr(model, "use_interactions_api", False)
    )
    if not supports_gemini_cache:
        return None
    params = inspect.signature(ContextCacheConfig).parameters
    kwargs: dict[str, Any] = {
        "min_tokens": 2048,
        "ttl_seconds": 1800,
        "cache_intervals": 10,
        "create_http_options": types.HttpOptions(timeout=5000),
    }
    return ContextCacheConfig(**{k: v for k, v in kwargs.items() if k in params})


@dataclass
class _InvocationState:
    limit: int
    calls: int = 0
    last_progress: float | None = None
    errors: dict[str, BaseException] | None = None

    def record_error(self, agent_name: str, error: BaseException) -> None:
        if self.errors is None:
            self.errors = {}
        self.errors[agent_name] = error


class InvocationBudgetPlugin(BasePlugin):
    """Per-invocation budget, branch prompt routing, and error isolation for pooled Runners."""

    def __init__(self) -> None:
        super().__init__(name="hushh_receipt_batch_budget")
        self._runs: OrderedDict[str, _InvocationState] = OrderedDict()

    def register(self, run_key: str, *, limit: int) -> None:
        while len(self._runs) >= _MAX_ACTIVE_INVOCATIONS:
            self._runs.popitem(last=False)
        self._runs[run_key] = _InvocationState(limit=max(1, limit))

    def state_for(self, run_key: str) -> _InvocationState | None:
        return self._runs.get(run_key)

    def clear(self, run_key: str) -> _InvocationState | None:
        return self._runs.pop(run_key, None)

    def _run_key(self, callback_context: Any) -> str:
        state = getattr(callback_context, "state", None)
        if state is not None:
            run_key = state.get("_batch_run_key")
            if isinstance(run_key, str) and run_key:
                return run_key
        return str(getattr(callback_context, "invocation_id", "") or "")

    def _ensure_state(self, run_key: str) -> _InvocationState:
        state = self._runs.get(run_key)
        if state is None:
            self.register(run_key, limit=_MAX_PARALLEL_BATCHES)
            state = self._runs[run_key]
        return state

    async def before_model_callback(self, *, callback_context: Any, llm_request: Any):
        state = self._ensure_state(self._run_key(callback_context))
        if state.calls >= state.limit:
            raise SpecialistAdkCallLimitError("Receipt batch model-call budget exhausted")
        state.calls += 1
        agent_name = str(getattr(callback_context, "agent_name", "") or "")
        branch_prompt = callback_context.state.get(f"batch_prompt_{agent_name}")
        if isinstance(branch_prompt, str) and branch_prompt:
            llm_request.contents = [
                types.Content(role="user", parts=[types.Part.from_text(text=branch_prompt)])
            ]
        return None

    async def after_model_callback(self, *, callback_context: Any, llm_response: Any):
        state = self._runs.get(self._run_key(callback_context))
        if state is not None:
            state.last_progress = asyncio.get_running_loop().time()
        return None

    async def on_model_error_callback(
        self, *, callback_context: Any, llm_request: Any, error: Exception
    ) -> LlmResponse | None:
        state = self._ensure_state(self._run_key(callback_context))
        agent_name = str(getattr(callback_context, "agent_name", "") or "")
        state.record_error(agent_name, error)
        state.last_progress = asyncio.get_running_loop().time()
        return LlmResponse(
            content=types.Content(role="model", parts=[types.Part.from_text(text="")])
        )


@dataclass(frozen=True)
class _PooledBatchRunner:
    app_name: str
    runner: Runner
    session_service: InMemorySessionService
    plugin: InvocationBudgetPlugin
    grounding_plugin: ReceiptGroundingPlugin
    worker_names: tuple[str, ...]


_RUNNER_POOL: OrderedDict[tuple[str, str, int, bool], _PooledBatchRunner] = OrderedDict()


def clear_receipt_runner_pool() -> None:
    """Clear pooled ADK runners (for tests or controlled shutdown)."""
    _RUNNER_POOL.clear()


def _create_workers(
    *,
    gene: AgentSubagentConfig,
    output_schema: Any,
    resolved_model: Any,
    model_name: str,
    worker_names: tuple[str, ...],
) -> list[LlmAgent]:
    instruction = str(gene.system_instruction or "").strip()
    if not instruction:
        raise ValueError("Receipt batch extractor instruction is required")
    gen_config = build_generate_content_config(
        types,
        model_name,
        response_mime_type="application/json",
        automatic_function_calling=types.AutomaticFunctionCallingConfig(disable=True),
        max_output_tokens=gene.performance.max_output_tokens,
        thinking_config=thinking_config_for(model_name, gene.model.thinking_level, types),
    )
    return [
        LlmAgent(
            name=name,
            description=gene.description,
            instruction=instruction,
            model=resolved_model,
            mode="single_turn",
            include_contents="none",
            disallow_transfer_to_parent=True,
            disallow_transfer_to_peers=True,
            tools=[],
            output_schema=output_schema,
            generate_content_config=gen_config,
        )
        for name in worker_names
    ]


def _build_batch_runner(
    *,
    gene: AgentSubagentConfig,
    output_schema: Any,
    worker_count: int,
    model: Any | None,
) -> tuple[_PooledBatchRunner, bool, list[Runner]]:
    configured_model = resolve_fleet_model_name(gene.model.name)
    poolable = model is None
    resolved_model = (
        build_managed_regional_gemini_adk_model(configured_model) if model is None else model
    )
    model_name = (
        resolved_model
        if isinstance(resolved_model, str)
        else str(getattr(resolved_model, "model", "") or configured_model)
    )
    cache_cfg = receipt_context_cache_config(resolved_model)
    pool_key = (configured_model, str(gene.id), worker_count, cache_cfg is not None)
    if poolable and pool_key in _RUNNER_POOL:
        _RUNNER_POOL.move_to_end(pool_key)
        return _RUNNER_POOL[pool_key], True, []

    worker_names = tuple(f"receipt_batch_worker_{idx}" for idx in range(worker_count))
    workers = _create_workers(
        gene=gene,
        output_schema=output_schema,
        resolved_model=resolved_model,
        model_name=model_name,
        worker_names=worker_names,
    )
    extract_stage = (
        workers
        if worker_count == 1
        else [ParallelAgent(name="receipt_batch_fanout", sub_agents=workers)]
    )
    preparse = ReceiptPreparseAgent(
        name="receipt_preparse",
        description="Deterministic Tier-0 JSON-LD preparse and nonce fencing stage.",
    )
    fallback_gate = ReceiptFallbackGateAgent(
        name="receipt_fallback_gate",
        description="Deterministic Stage-2.5 isolation and fallback handoff gate.",
    )
    root_agent = SequentialAgent(
        name="receipt_batch_pipeline",
        sub_agents=[preparse, *extract_stage, fallback_gate],
    )
    plugin = InvocationBudgetPlugin()
    grounding_plugin = ReceiptGroundingPlugin()
    telemetry_plugin = ReceiptTelemetryPlugin(
        stage="batch_extract",
        default_cache_mode="explicit_adk" if cache_cfg is not None else "implicit_only",
    )
    app_name = f"hushh_receipt_batch_{worker_count}"
    app_kwargs: dict[str, Any] = {
        "name": app_name,
        "root_agent": root_agent,
        "plugins": [
            plugin,
            grounding_plugin,
            telemetry_plugin,
            *product_activity_plugins("agent_email"),
        ],
    }
    if cache_cfg is not None:
        app_kwargs["context_cache_config"] = cache_cfg
    session_service = InMemorySessionService()
    bundle = _PooledBatchRunner(
        app_name=app_name,
        runner=Runner(app=App(**app_kwargs), session_service=session_service),
        session_service=session_service,
        plugin=plugin,
        grounding_plugin=grounding_plugin,
        worker_names=worker_names,
    )
    evicted: list[Runner] = []
    if poolable:
        while len(_RUNNER_POOL) >= _POOL_MAX_SIZE:
            _evicted_key, evicted_bundle = _RUNNER_POOL.popitem(last=False)
            evicted.append(evicted_bundle.runner)
        _RUNNER_POOL[pool_key] = bundle
    return bundle, poolable, evicted


def _decode_branch_results(
    *,
    branch_meta: Sequence[tuple[str, list[str], dict[str, dict[str, Any]]]],
    raw_outputs: dict[str, str],
    branch_errors: dict[str, BaseException],
    run_error: BaseException | None,
    output_schema: Any,
) -> list[BatchBranchResult]:
    results: list[BatchBranchResult] = []
    for worker_name, refs, evidences_by_ref in branch_meta:
        refs_tuple = tuple(refs)
        branch_exc = branch_errors.get(worker_name) or (
            run_error if worker_name not in raw_outputs else None
        )
        if branch_exc is not None:
            kind = "timeout" if isinstance(branch_exc, TimeoutError) else "unavailable"
            results.append(BatchBranchResult(refs_tuple, None, branch_exc, kind))
            continue
        raw_text = raw_outputs.get(worker_name, "").strip()
        if not raw_text:
            err = SingleTurnEmptyResponseError("single-turn agent returned an empty response")
            results.append(BatchBranchResult(refs_tuple, None, err, "empty_response"))
            continue
        try:
            decoded = _decode(raw_text, output_schema)
        except SingleTurnDecodeError as decode_err:
            results.append(BatchBranchResult(refs_tuple, None, decode_err, decode_err.stage))
            continue
        except ValueError as val_err:
            results.append(BatchBranchResult(refs_tuple, None, val_err, "invalid_json"))
            continue
        results.append(validate_and_unscope_batch(decoded, refs, evidences_by_ref))
    return results


def _prepare_batch_session_state(
    *,
    session_id: str,
    chunks: list[list[tuple[str, dict[str, Any], dict[str, Any]]]],
    worker_names: tuple[str, ...],
) -> tuple[dict[str, Any], list[tuple[str, list[str], dict[str, dict[str, Any]]]]]:
    preparse_chunks: list[dict[str, Any]] = []
    evidences_by_ref: dict[str, dict[str, Any]] = {}
    branch_meta: list[tuple[str, list[str], dict[str, dict[str, Any]]]] = []
    for idx, chunk in enumerate(chunks):
        worker_name = worker_names[idx]
        preparse_chunks.append(
            {
                "worker_name": worker_name,
                "items": [{"ref": ref, "model_input": mi} for ref, _ev, mi in chunk],
            }
        )
        chunk_evidences = {ref: ev for ref, ev, _ in chunk}
        evidences_by_ref.update(chunk_evidences)
        branch_meta.append((worker_name, [ref for ref, _, _ in chunk], chunk_evidences))
    state = {
        "_batch_run_key": session_id,
        "preparse_chunks": preparse_chunks,
        "evidences_by_ref": evidences_by_ref,
    }
    return state, branch_meta


async def _collect_worker_outputs(
    *,
    bundle: _PooledBatchRunner,
    user_id: str,
    session_id: str,
    worker_count: int,
    timeout_seconds: float,
) -> tuple[dict[str, str], BaseException | None]:
    raw_outputs: dict[str, str] = {}
    run_error: BaseException | None = None

    def _last_progress() -> float | None:
        st = bundle.plugin.state_for(session_id)
        return st.last_progress if st is not None else None

    try:
        source = bundle.runner.run_async(
            user_id=user_id,
            session_id=session_id,
            new_message=types.Content(
                role="user", parts=[types.Part.from_text(text="Assess receipt batch.")]
            ),
            run_config=RunConfig(
                max_llm_calls=worker_count,
                streaming_mode=StreamingMode.NONE,
                telemetry=private_telemetry(),
            ),
        )
        async for event in bounded_adk_events(
            source,
            first_event_timeout_s=timeout_seconds,
            between_event_timeout_s=timeout_seconds,
            total_timeout_s=timeout_seconds,
            progress_timestamp=_last_progress,
        ):
            if event.author in bundle.worker_names and event.is_final_response() and event.content:
                text = "".join(
                    part.text
                    for part in (event.content.parts or [])
                    if isinstance(part.text, str) and not part.thought
                )
                if text:
                    raw_outputs[event.author] = text
    except BaseException as exc:
        run_error = exc
    return raw_outputs, run_error


# A sequential wave is not started with less budget than this: it could not
# finish a model call, and starting it would only spend model cost.
_MIN_WAVE_SECONDS = 1.0


def _wave_timeout(
    timeout_seconds: float, remaining_seconds: Callable[[], float | None] | None
) -> float | None:
    """This wave's timeout from the budget left now, or None when it cannot fit."""
    remaining = remaining_seconds() if remaining_seconds is not None else None
    if remaining is None:
        return timeout_seconds
    if remaining < _MIN_WAVE_SECONDS:
        return None
    return min(timeout_seconds, remaining)


def _skipped_wave(
    wave_chunks: Sequence[Sequence[tuple[str, dict[str, Any], dict[str, Any]]]],
) -> list[BatchBranchResult]:
    error = TimeoutError("Receipt batch wave skipped: no budget left")
    return [
        BatchBranchResult(tuple(ref for ref, _ev, _mi in chunk), None, error, "timeout")
        for chunk in wave_chunks
    ]


async def run_receipt_batches(
    *,
    gene: AgentSubagentConfig,
    output_schema: Any,
    candidates: Sequence[tuple[str, dict[str, Any], dict[str, Any]]],
    user_id: str,
    consent_token: str,
    model: Any | None = None,
    timeout_seconds: float = 25.0,
    target_batch_size: int | None = None,
    max_parallel_batches: int | None = None,
    remaining_seconds: Callable[[], float | None] | None = None,
) -> list[BatchBranchResult]:
    """Run receipt candidates through ADK SequentialAgent -> ParallelAgent batch workers.

    ``remaining_seconds`` reports the caller's budget left (None when unbounded).
    Each sequential wave clamps its timeout to it when the wave starts, and a
    wave that cannot get ``_MIN_WAVE_SECONDS`` is not started: its refs come back
    as timeouts so the caller can defer them and keep earlier waves' results.
    """
    if not candidates:
        return []
    if not str(user_id or "").strip() or not str(consent_token or "").strip():
        raise ValueError("Receipt batch authority is required")

    chunks = split_candidate_batches(candidates, target_batch_size=target_batch_size)
    if max_parallel_batches is not None and 1 <= max_parallel_batches < len(chunks):
        combined: list[BatchBranchResult] = []
        for idx in range(0, len(chunks), max_parallel_batches):
            wave_chunks = chunks[idx : idx + max_parallel_batches]
            wave_timeout = _wave_timeout(timeout_seconds, remaining_seconds)
            if wave_timeout is None:
                combined.extend(_skipped_wave(wave_chunks))
                continue
            wave_candidates = [item for chunk in wave_chunks for item in chunk]
            combined.extend(
                await run_receipt_batches(
                    gene=gene,
                    output_schema=output_schema,
                    candidates=wave_candidates,
                    user_id=user_id,
                    consent_token=consent_token,
                    model=model,
                    timeout_seconds=wave_timeout,
                    target_batch_size=target_batch_size,
                    max_parallel_batches=None,
                )
            )
        return combined
    worker_count = len(chunks)
    bundle, is_pooled, evicted = _build_batch_runner(
        gene=gene, output_schema=output_schema, worker_count=worker_count, model=model
    )
    session_id = f"rcpt_batch_{uuid.uuid4().hex}"
    session_state, branch_meta = _prepare_batch_session_state(
        session_id=session_id, chunks=chunks, worker_names=bundle.worker_names
    )
    registered = False
    created_session = False
    raw_outputs: dict[str, str] = {}
    run_error: BaseException | None = None
    inv_snapshot: _InvocationState | None = None
    try:
        bundle.plugin.register(session_id, limit=worker_count)
        registered = True
        await bundle.session_service.create_session(
            app_name=bundle.app_name, user_id=user_id, session_id=session_id, state=session_state
        )
        created_session = True
        with (
            HushhContext(user_id=user_id, consent_token=consent_token),
            bind_validated_output_schema(output_schema),
        ):
            raw_outputs, run_error = await _collect_worker_outputs(
                bundle=bundle,
                user_id=user_id,
                session_id=session_id,
                worker_count=worker_count,
                timeout_seconds=timeout_seconds,
            )
    finally:
        if registered:
            inv_snapshot = bundle.plugin.clear(session_id)
        bundle.grounding_plugin.clear(session_id)
        if created_session:
            try:
                await bundle.session_service.delete_session(
                    app_name=bundle.app_name, user_id=user_id, session_id=session_id
                )
            except Exception:  # noqa: BLE001 - best-effort cleanup
                pass
        if not is_pooled:
            try:
                await _close_runner(bundle.runner)
            except Exception:  # noqa: BLE001 - never mask caller result/error
                _logger.warning("receipt_batch_runner.close_failed")
        for evicted_runner in evicted:
            try:
                await _close_runner(evicted_runner)
            except Exception:  # noqa: BLE001 - never mask caller result/error
                _logger.warning("receipt_batch_runner.evicted_close_failed")

    if isinstance(run_error, asyncio.CancelledError):
        raise run_error
    return _decode_branch_results(
        branch_meta=branch_meta,
        raw_outputs=raw_outputs,
        branch_errors=(inv_snapshot.errors or {}) if inv_snapshot is not None else {},
        run_error=run_error,
        output_schema=output_schema,
    )


__all__ = [
    "BatchBranchResult",
    "InvocationBudgetPlugin",
    "batch_extractor_enabled",
    "build_batch_prompt",
    "clear_receipt_runner_pool",
    "receipt_batch_size",
    "receipt_context_cache_config",
    "run_receipt_batches",
    "scope_model_input",
    "split_candidate_batches",
    "validate_and_unscope_batch",
]
