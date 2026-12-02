"""Content-free ADK telemetry plugin for the Mail Receipts pipeline.

Observes ADK lifecycle callbacks and emits strictly numeric/enum structured logs
under ``receipt_pipeline.telemetry``. Never reads or logs prompts, email bodies,
merchant names, amounts, subjects, email addresses, or quotes.
"""

from __future__ import annotations

import logging
import time
from collections import OrderedDict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from google.adk.plugins.base_plugin import BasePlugin

_logger = logging.getLogger(__name__)
_MAX_TRACKED_RUNS = 512

ALLOWED_STAGES: frozenset[str] = frozenset(
    {"batch_extract", "single_extract", "reconcile", "deep_resolve", "attachment_ocr"}
)
ALLOWED_CACHE_MODES: frozenset[str] = frozenset({"explicit_adk", "implicit_only", "off"})
ALLOWED_RESOLVER_TOOLS: frozenset[str] = frozenset(
    {
        "read_same_thread_messages",
        "read_receipt_attachment",
        "read_batch_merchant_peers",
        "ocr_attachment",
    }
)


def _safe_int(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    return max(0, int(value))


def _safe_enum(value: Any, allowed: frozenset[str], default: str) -> str:
    return value if isinstance(value, str) and value in allowed else default


def _safe_tools(values: Any) -> list[str]:
    if not isinstance(values, Iterable) or isinstance(values, (str, bytes)):
        return []
    seen: list[str] = []
    for item in values:
        if isinstance(item, str) and item in ALLOWED_RESOLVER_TOOLS and item not in seen:
            seen.append(item)
    return seen


@dataclass
class ReceiptTelemetryRecord:
    """Strictly content-free counters for one receipt pipeline stage invocation."""

    stage: str = "batch_extract"
    started_at: float = field(default_factory=time.monotonic)
    stage_ms: int = 0
    model_calls: int = 0
    prompt_tokens: int = 0
    output_tokens: int = 0
    thoughts_tokens: int = 0
    cached_tokens: int = 0
    cache_mode: str = "off"
    jsonld_hit_count: int = 0
    fallback_count: int = 0
    reconciler_skipped: bool = False
    grounding_rejected_count: int = 0
    injection_quarantine_count: int = 0
    resolver_tools_used: list[str] = field(default_factory=list)

    def to_safe_fields(self) -> dict[str, Any]:
        return {
            "stage": _safe_enum(self.stage, ALLOWED_STAGES, "batch_extract"),
            "stage_ms": _safe_int(self.stage_ms),
            "model_calls": _safe_int(self.model_calls),
            "prompt_tokens": _safe_int(self.prompt_tokens),
            "output_tokens": _safe_int(self.output_tokens),
            "thoughts_tokens": _safe_int(self.thoughts_tokens),
            "cached_tokens": _safe_int(self.cached_tokens),
            "cache_mode": _safe_enum(self.cache_mode, ALLOWED_CACHE_MODES, "off"),
            "jsonld_hit_count": _safe_int(self.jsonld_hit_count),
            "fallback_count": _safe_int(self.fallback_count),
            "reconciler_skipped": bool(self.reconciler_skipped),
            "grounding_rejected_count": _safe_int(self.grounding_rejected_count),
            "injection_quarantine_count": _safe_int(self.injection_quarantine_count),
            "resolver_tools_used": _safe_tools(self.resolver_tools_used),
        }


def emit_receipt_telemetry(record: ReceiptTelemetryRecord) -> dict[str, Any]:
    """Emit one content-free ``receipt_pipeline.telemetry`` structured log entry.

    Tool names are logged in dotted form (e.g. ``read.same.thread.messages``) so
    the production log redactor (which masks 24-128 char ``[A-Za-z0-9_-]`` tokens
    as opaque identifiers) preserves them in observability logs.
    """
    fields = record.to_safe_fields()
    tools_csv = (
        ",".join(tool.replace("_", ".") for tool in fields["resolver_tools_used"])
        if fields["resolver_tools_used"]
        else "none"
    )
    _logger.info(
        "receipt_pipeline.telemetry stage=%s stage_ms=%d model_calls=%d "
        "prompt_tokens=%d output_tokens=%d thoughts_tokens=%d cached_tokens=%d "
        "cache_mode=%s jsonld_hit_count=%d fallback_count=%d reconciler_skipped=%s "
        "grounding_rejected_count=%d injection_quarantine_count=%d resolver_tools_used=%s",
        fields["stage"],
        fields["stage_ms"],
        fields["model_calls"],
        fields["prompt_tokens"],
        fields["output_tokens"],
        fields["thoughts_tokens"],
        fields["cached_tokens"],
        fields["cache_mode"],
        fields["jsonld_hit_count"],
        fields["fallback_count"],
        str(fields["reconciler_skipped"]).lower(),
        fields["grounding_rejected_count"],
        fields["injection_quarantine_count"],
        tools_csv,
    )
    return fields


def _merge_state_counters(record: ReceiptTelemetryRecord, state: Any) -> None:
    if state is None or not hasattr(state, "get"):
        return
    record.cache_mode = _safe_enum(
        state.get("_telemetry_cache_mode"), ALLOWED_CACHE_MODES, record.cache_mode
    )
    preparse = state.get("preparse_stats")
    if isinstance(preparse, Mapping):
        record.jsonld_hit_count = max(
            record.jsonld_hit_count, _safe_int(preparse.get("jsonld_hit_count"))
        )
    grounding = state.get("grounding_stats")
    if isinstance(grounding, Mapping):
        rejected = grounding.get("rejected")
        if isinstance(rejected, Mapping):
            total_rejected = sum(_safe_int(v) for v in rejected.values())
            record.grounding_rejected_count = max(record.grounding_rejected_count, total_rejected)
    overrides = state.get("_telemetry_counters")
    if isinstance(overrides, Mapping):
        record.fallback_count = max(
            record.fallback_count, _safe_int(overrides.get("fallback_count"))
        )
        record.injection_quarantine_count = max(
            record.injection_quarantine_count,
            _safe_int(overrides.get("injection_quarantine_count")),
        )
        if overrides.get("reconciler_skipped") is True:
            record.reconciler_skipped = True
        for tool_name in _safe_tools(overrides.get("resolver_tools_used")):
            if tool_name not in record.resolver_tools_used:
                record.resolver_tools_used.append(tool_name)


class ReceiptTelemetryPlugin(BasePlugin):
    """ADK BasePlugin emitting strictly content-free receipt pipeline telemetry."""

    def __init__(self, *, stage: str = "batch_extract", default_cache_mode: str = "off") -> None:
        super().__init__(name="hushh_receipt_telemetry")
        self._stage = _safe_enum(stage, ALLOWED_STAGES, "batch_extract")
        self._default_cache_mode = _safe_enum(default_cache_mode, ALLOWED_CACHE_MODES, "off")
        self._runs: OrderedDict[str, ReceiptTelemetryRecord] = OrderedDict()

    def _run_key_from_state(self, state: Any, invocation_id: Any) -> str:
        if state is not None and hasattr(state, "get"):
            for key in ("_telemetry_run_key", "_batch_run_key"):
                candidate = state.get(key)
                if isinstance(candidate, str) and candidate:
                    return candidate
        return str(invocation_id or "default")

    def _ensure_record(self, run_key: str) -> ReceiptTelemetryRecord:
        record = self._runs.get(run_key)
        if record is None:
            while len(self._runs) >= _MAX_TRACKED_RUNS:
                self._runs.popitem(last=False)
            record = ReceiptTelemetryRecord(
                stage=self._stage,
                started_at=time.monotonic(),
                cache_mode=self._default_cache_mode,
            )
            self._runs[run_key] = record
        return record

    def record_external_counters(
        self,
        run_key: str,
        *,
        fallback_count: int = 0,
        injection_quarantine_count: int = 0,
        grounding_rejected_count: int = 0,
        reconciler_skipped: bool = False,
        resolver_tools_used: Iterable[str] = (),
    ) -> None:
        record = self._ensure_record(run_key)
        record.fallback_count += _safe_int(fallback_count)
        record.injection_quarantine_count += _safe_int(injection_quarantine_count)
        record.grounding_rejected_count += _safe_int(grounding_rejected_count)
        if reconciler_skipped:
            record.reconciler_skipped = True
        for tool_name in _safe_tools(resolver_tools_used):
            if tool_name not in record.resolver_tools_used:
                record.resolver_tools_used.append(tool_name)

    async def before_run_callback(self, *, invocation_context: Any):
        session = getattr(invocation_context, "session", None)
        state = getattr(session, "state", None)
        run_key = self._run_key_from_state(
            state, getattr(invocation_context, "invocation_id", None)
        )
        record = self._ensure_record(run_key)
        record.started_at = time.monotonic()
        _merge_state_counters(record, state)
        return None

    async def before_model_callback(self, *, callback_context: Any, llm_request: Any):
        _ = llm_request
        state = getattr(callback_context, "state", None)
        run_key = self._run_key_from_state(state, getattr(callback_context, "invocation_id", None))
        record = self._ensure_record(run_key)
        record.model_calls += 1
        return None

    async def after_model_callback(self, *, callback_context: Any, llm_response: Any):
        state = getattr(callback_context, "state", None)
        run_key = self._run_key_from_state(state, getattr(callback_context, "invocation_id", None))
        record = self._ensure_record(run_key)
        usage = getattr(llm_response, "usage_metadata", None)
        if usage is not None:
            record.prompt_tokens += _safe_int(getattr(usage, "prompt_token_count", 0))
            record.output_tokens += _safe_int(getattr(usage, "candidates_token_count", 0))
            record.thoughts_tokens += _safe_int(getattr(usage, "thoughts_token_count", 0))
            record.cached_tokens += _safe_int(getattr(usage, "cached_content_token_count", 0))
        return None

    async def after_tool_callback(
        self, *, tool: Any, tool_args: dict[str, Any], tool_context: Any, result: Any
    ):
        _ = (tool_args, result)
        state = getattr(tool_context, "state", None)
        run_key = self._run_key_from_state(state, getattr(tool_context, "invocation_id", None))
        record = self._ensure_record(run_key)
        name = str(getattr(tool, "name", "") or "")
        if name in ALLOWED_RESOLVER_TOOLS and name not in record.resolver_tools_used:
            record.resolver_tools_used.append(name)
        return None

    async def after_run_callback(self, *, invocation_context: Any) -> None:
        session = getattr(invocation_context, "session", None)
        state = getattr(session, "state", None)
        run_key = self._run_key_from_state(
            state, getattr(invocation_context, "invocation_id", None)
        )
        record = self._runs.pop(run_key, None) or ReceiptTelemetryRecord(
            stage=self._stage, cache_mode=self._default_cache_mode
        )
        record.stage_ms = max(0, int((time.monotonic() - record.started_at) * 1000))
        _merge_state_counters(record, state)
        emit_receipt_telemetry(record)


__all__ = [
    "ALLOWED_CACHE_MODES",
    "ALLOWED_RESOLVER_TOOLS",
    "ALLOWED_STAGES",
    "ReceiptTelemetryPlugin",
    "ReceiptTelemetryRecord",
    "emit_receipt_telemetry",
]
