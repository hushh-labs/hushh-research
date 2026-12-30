"""Turn timing for the private agent's canonical AG-UI transport.

``ADKAgent`` streams AG-UI protocol events straight to the client and records
nothing about how long a turn took. ``TimedADKAgent`` wraps ``run`` and logs one
line per turn in the same shape as ``one_text_turn_complete`` in
``text_runtime``. The line carries only timing counters, a head label and the
first eight characters of the client-random ``run_id``. It never carries the
user id, the thread id, the state projection or any message text.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import hashlib
import hmac
import itertools
import json
import logging
import os
import re
import secrets
import threading
import time
from collections.abc import AsyncGenerator, Awaitable, Callable, Iterator
from contextlib import aclosing
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from typing import Any, cast
from uuid import uuid4

from ag_ui.core import (
    BaseEvent,
    CustomEvent,
    EventType,
    Interrupt,
    RunAgentInput,
    RunFinishedInterruptOutcome,
    ToolMessage,
)
from ag_ui_adk import ADKAgent
from google.adk.models.llm_response import LlmResponse
from google.adk.plugins.base_plugin import BasePlugin

from hushh_mcp.one_adk import queued_input
from hushh_mcp.one_adk.drive_result_privacy import (
    ConfirmationWireProjection,
    governed_call_ids,
    redact_drive_wire_event,
)
from hushh_mcp.one_adk.external_read_boundary import before_external_read_model
from hushh_mcp.one_adk.mcp_call_approval import supersede_unanswered_reviews
from hushh_mcp.one_adk.mcp_pending_call import pending_resume_scope
from hushh_mcp.one_adk.mcp_turn_scope import consume_turn_configurations, mcp_turn_scope
from hushh_mcp.one_adk.output_privacy import (
    CHAT_KEY_RUN_ERROR,
    ThoughtSummaryReplayFilter,
    drop_empty_history_parts,
    drop_replayed_tool_placeholders,
    normalize_history_error,
    public_event,
    safe_exception_event,
)
from hushh_mcp.one_adk.run_errors import (
    ONE_ALLOWANCE_EXHAUSTED_RUN_ERROR,
    ONE_HIGH_DEMAND_RUN_ERROR,
    server_is_draining,
)
from hushh_mcp.one_adk.run_errors import (
    error_class as _error_class,
)
from hushh_mcp.one_adk.run_errors import (
    error_code as _error_code,
)
from hushh_mcp.one_adk.specialist_focus import scope_email_workspace_tools
from hushh_mcp.one_adk.text_attachments import render_text_attachments_for_model
from hushh_mcp.services import (
    one_usage_allowance_service as _one_usage_allowance_service,  # noqa: F401
)
from hushh_mcp.services.chat_key import (
    current_chat_key_markers,
    retain_request_chat_key,
)
from hushh_mcp.services.pod_resource_snapshot import current_memory_mb

logger = logging.getLogger(__name__)


def event_carries_chat_key(event: BaseEvent, markers: tuple[str, ...]) -> bool:
    """True when a wire event would carry the request's chat key in any form."""
    if not markers:
        return False
    try:
        serialized = event.model_dump_json()
    except Exception:  # noqa: BLE001 - an unserializable event is refused, not sent
        return True
    return any(marker in serialized for marker in markers)


def _bridge_failure_kind(exc_info: Any) -> str:
    """Classify an exception without logging provider-controlled class names."""
    if not isinstance(exc_info, tuple) or not exc_info:
        return "unknown"
    error_type = exc_info[0]
    if not isinstance(error_type, type):
        return "unknown"
    if issubclass(error_type, TimeoutError):
        return "timeout"
    if issubclass(error_type, ConnectionError):
        return "connection"
    if issubclass(error_type, PermissionError):
        return "permission"
    if issubclass(error_type, ValueError):
        return "validation"
    if issubclass(error_type, KeyError):
        return "missing_key"
    return "other"


def _bridge_failure_phase(message: Any) -> str:
    """Recognize only fixed bridge log prefixes, never emit raw log text."""
    if not isinstance(message, str):
        return "other"
    if message.startswith("Background execution error:"):
        return "background"
    if message.startswith("Error in new execution:"):
        return "execution"
    if message.startswith("Error handling tool results:"):
        return "tool_results"
    return "other"


class _NoModelTextPreview(logging.Filter):
    """Keep adapter previews and exception bodies out of hosted logs."""

    def filter(self, record: logging.LogRecord) -> bool:
        if record.levelno >= logging.WARNING:
            # The installed adapter interpolates raw provider exceptions and
            # attaches tracebacks. Retain only fixed phase and exception-kind
            # labels; never emit provider-controlled messages or class names.
            phase = _bridge_failure_phase(record.msg)
            kind = _bridge_failure_kind(record.exc_info)
            record.msg = f"[ADK_BRIDGE] phase={phase} kind={kind} details=[redacted]"
            record.args = ()
            record.exc_info = None
            record.exc_text = None
            record.stack_info = None
        elif record.getMessage().startswith("[ADK_EVENT]"):
            record.msg = "[ADK_EVENT] content=[redacted]"
            record.args = ()
        return True


_bridge_logger = logging.getLogger("ag_ui_adk.adk_agent")
if not any(isinstance(item, _NoModelTextPreview) for item in _bridge_logger.filters):
    _bridge_logger.addFilter(_NoModelTextPreview())


class _NoEndpointPayload(_NoModelTextPreview):
    """The installed SSE endpoint logs full serialized events at DEBUG."""

    def filter(self, record: logging.LogRecord) -> bool:
        if record.levelno < logging.WARNING:
            return False
        return super().filter(record)


_endpoint_logger = logging.getLogger("ag_ui_adk.endpoint")
if not any(isinstance(item, _NoEndpointPayload) for item in _endpoint_logger.filters):
    _endpoint_logger.addFilter(_NoEndpointPayload())

HEAD_ONE = "one"
HEAD_INTRO = "intro"
HEAD_UNLABELED = "unlabeled"

OUTCOME_FINISHED = "finished"
OUTCOME_ERROR = "error"
OUTCOME_CLIENT_DISCONNECT = "client_disconnect"
OUTCOME_SERVER_RESTARTING = "server_restarting"

TOOL_OUTCOME_OK = "ok"
TOOL_OUTCOME_DENIED = "denied"
TOOL_OUTCOME_UNAVAILABLE = "unavailable"
TOOL_OUTCOME_ERROR = "error"
TOOL_OUTCOME_CANCELLED = "cancelled"

_TOOL_DENIED_STATUSES: frozenset[str] = frozenset(
    {
        "blocked",
        "denied",
        "refused",
        "forbidden",
        "unauthorized",
        "permission_required",
        "authorization_required",
        "consent_required",
        "not_accessible",
        "owner_mismatch",
        "domain_disabled",
    }
)
_TOOL_UNAVAILABLE_STATUSES: frozenset[str] = frozenset(
    {
        "unavailable",
        "connection_required",
        "not_connected",
        "disconnected",
        "unsupported",
        "committee_unavailable",
        "offline",
        "timeout",
        "rate_limited",
    }
)
_TOOL_ERROR_STATUSES: frozenset[str] = frozenset(
    {
        "error",
        "failed",
        "invalid_argument",
        "invalid_proposal",
        "invalid_request",
        "invalid",
        "invalid_a2ui_surface",
        "not_found",
    }
)
_TOOL_CANCELLED_STATUSES: frozenset[str] = frozenset({"cancelled", "canceled"})
_SAFE_TOOL_NAME_PATTERN = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,79}$")
_SAFE_IDENTIFIER_PATTERN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
_SAFE_TOOL_ERROR_CODE_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,47}$")
_SAFE_CORRELATION_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_HEX_SECRET_PATTERN = re.compile(r"^[0-9a-fA-F]{24,}$")
_TOOL_TELEMETRY_MAX_PENDING = 512
_TOOL_TELEMETRY_STALE_SECONDS = 600.0

_FIRST_VISIBLE_EVENT_TYPES = frozenset(
    {EventType.TEXT_MESSAGE_CONTENT, EventType.TOOL_CALL_START, EventType.CUSTOM}
)
_SPECIALIST_TOOL_PREFIX = "ask_"
_CORRELATION_KEY = secrets.token_bytes(32)
_DETAILED_TIMING_ENV = "HUSHH_ONE_CHAT_TIMING_DETAIL"
_MODEL_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")
FINANCE_PREROUTE_ROUTES: frozenset[str] = frozenset(
    {
        "none",
        "finance.market_quote",
        "finance.stock_verdict_debate",
        "finance.portfolio_inspection",
        "finance.portfolio_optimize",
        "finance.plaid_cashflow_nws",
        "finance.statement_import",
        "finance.advisor_ria",
        "finance.wallet_cards",
        "finance.earnings",
        "finance.cross_domain_money",
    }
)
_ALLOWED_THINKING_LEVELS: frozenset[str] = frozenset(
    {"MINIMAL", "LOW", "MEDIUM", "HIGH", "DEFAULT", "PROVIDER_DEFAULT", "UNAVAILABLE"}
)
_FINANCE_STAGE_FIELDS: dict[str, str] = {
    "preroute": "preroute_ms",
    "prefetch_wait": "prefetch_wait_ms",
    "skill_load": "skill_load_ms",
    "portfolio_bounce": "portfolio_bounce_ms",
    "quote_fetch": "quote_fetch_ms",
    "a2ui_emit": "a2ui_emit_ms",
}
_CURRENT_TURN: contextvars.ContextVar[TurnTiming | None] = contextvars.ContextVar(
    "one_chat_turn_timing", default=None
)
_ANONYMOUS_OWNER_PREFIX = "anonymous:"
# Process-local turn counter and warmup flag. A worker's first turn pays one-time
# setup that later turns do not (measured 2026-09-27: 3.6-41 s before the first
# model call against 94 ms warm), so the timing line says which kind it was.
_PROCESS_TURNS = itertools.count(1)
_TURN_PATH_WARMED = threading.Event()
# The detached-turn hook reads the sealed session and sends one bare push. It is
# bounded so a slow store or provider can never hold the retained chat key long.
DETACHED_TURN_HOOK_TIMEOUT_SECONDS = 20.0
# The background run can settle while its answer still sits in the unbounded
# queue; the reader then decides, by delivering it or leaving. Wait this long.
CONSUMER_SETTLE_GRACE_SECONDS = 5.0
# Only a client that asks for it gets the push: the native app. A web tab's
# closed stream must not wake the person's phone.
NOTIFY_ON_DETACH_PROP = "notifyOnDetach"

DetachedTurnHook = Callable[[str, str], Awaitable[None]]


@dataclass
class DetachWatch:
    """Whether the stream consumer left before the bridge's background run settled.

    The bridge runs the ADK turn in its own task and keeps it running after the
    client disconnects, so the turn still finishes and persists. This records
    only what the completion notice needs: the owner and the conversation id. It
    never holds message text, state or a key.
    """

    owner_id: str
    conversation_id: str
    consumer_detached: bool = False
    # Set once the reader either handed on the terminal event or left.
    resolved: asyncio.Event = field(default_factory=asyncio.Event)


_CURRENT_DETACH: contextvars.ContextVar[DetachWatch | None] = contextvars.ContextVar(
    "one_chat_detach_watch", default=None
)
_CURRENT_TURN_IDENTITY: contextvars.ContextVar[tuple[str, str] | None] = contextvars.ContextVar(
    "one_chat_turn_identity", default=None
)


def opaque_correlation_id(value: Any) -> str:
    """A label that ties log lines together and reveals nothing about ``value``.

    Callers choose their own run and conversation ids, so one could hold an email.
    The key lives only in this process: a label cannot be guessed back from a list
    of addresses, and the same id keeps one label until the process restarts.
    It starts with a letter because log redaction hides an all-digit label as a phone.
    """
    raw = str(value or "")
    if not raw:
        return "-"
    return "a" + hmac.new(_CORRELATION_KEY, raw.encode(), hashlib.sha256).hexdigest()[:11]


def run_label(input_data: RunAgentInput) -> str:
    """Return the opaque run label used in the timing line."""
    return opaque_correlation_id(getattr(input_data, "run_id", ""))


def _ms_since(started_at: float, at: float | None) -> int | None:
    if at is None:
        return None
    return round((at - started_at) * 1000)


def _tool_schema_chars(tool_entries: Any) -> int:
    """Exact authored tool-schema byte count (avoids ``google.genai`` repr truncation)."""
    total = 0
    for entry in tool_entries or ():
        dumper = getattr(entry, "model_dump_json", None)
        if callable(dumper):
            try:
                total += len(dumper(exclude_none=True))
                continue
            except TypeError:
                try:
                    total += len(dumper())
                    continue
                except Exception:  # noqa: BLE001
                    pass
            except Exception:  # noqa: BLE001
                pass
        total += len(repr(entry))
    return total


# Waits that no model or tool time shows by itself.
TURN_STAGES = frozenset({"turn_setup", "scope_check", "people_reading", "people_lookup"})
_MAX_TIMED_STEPS = 24
# Where code stood in for a reading a model gives or would give. Each use is counted, so the
# rate can be read (docs/reference/backend-semantic-boundary.md, "Skips").
SEMANTIC_OVERRIDES = frozenset(
    {
        # A message that is only a new time is not sent to the guest reader.
        "guests_not_read_for_new_time",
        # The guest reader quoted the hour of "make it 2" as choice 2.
        "quoted_choice_was_a_new_time",
        # Memory that says an action happened, with nothing to show that it did.
        "memory_claim_not_written",
        "memory_claim_not_recalled",
    }
)


@dataclass
class TurnTiming:
    """Counters for one AG-UI run. Holds no identifying records by construction."""

    head: str
    run: str
    started_at: float
    first_visible_at: float | None = None
    first_activity_at: float | None = None
    first_answer_token_at: float | None = None
    first_tool_call_at: float | None = None
    events: int = 0
    tool_calls: int = 0
    specialist_calls: int = 0
    model_calls: int = 0
    model_call_total_ms: float = 0.0
    first_model_call_ms: float | None = None
    first_model_call_at: float | None = None
    # Set when ADK starts the root agent: the session is loaded, the bridge has
    # synced state and the person's message is appended.
    agent_started_at: float | None = None
    # Request receipt to the start of the reply stream; part of every total below.
    pre_stream_ms: float = 0.0
    instruction_ms: float = 0.0
    connector_discovery_ms: float = 0.0
    session_read_ms: float = 0.0
    session_decrypt_ms: float = 0.0
    session_append_ms: float = 0.0
    # Includes serialization/encryption plus the database write.
    session_persistence_ms: float = 0.0
    session_read_count: int = 0
    session_decrypt_count: int = 0
    session_append_count: int = 0
    session_persistence_count: int = 0
    # Between agent start and the first model call (#10997, 2026-12-21): Dev showed
    # 0.7 to 1.7 s there with no breakdown. Workspace settle is the connected-apps
    # check; pre-model writes are session saves the model call waited on; skipped
    # writes are events with nothing durable that needed no save.
    workspace_settle_ms: float = 0.0
    pre_model_write_ms: float = 0.0
    pre_model_write_count: int = 0
    session_write_skipped_count: int = 0
    process_turn: int = 0
    path_warmed: bool = False
    model_id: str = "unavailable"
    thinking_level: str = "unavailable"
    pending_model_call_starts: list[float] | None = None
    # Whole model steps, each tool call and each people stage, in order. Names come from
    # code, never from the turn. ``model_call_total_ms`` stops at a step's first chunk.
    model_step_started_at: float | None = None
    model_steps_ms: list[int] = field(default_factory=list)
    tool_steps: list[tuple[str, int]] = field(default_factory=list)
    stages: dict[str, tuple[int, float]] = field(default_factory=dict)
    semantic_overrides: dict[str, int] = field(default_factory=dict)
    prompt_chars_peak: int | None = None
    tool_schema_chars_peak: int | None = None
    history_items_peak: int | None = None
    outcome: str = OUTCOME_FINISHED
    error_class: str = "none"
    error_code: str = "none"
    tools_peak: int | None = None
    tools_schema_hash: str = "none"
    prompt_tokens: int = 0
    cached_tokens: int = 0
    output_tokens: int = 0
    thoughts_tokens: int = 0
    total_tokens: int = 0
    usage_calls: int = 0
    preroute_ms: float = 0.0
    preroute_route: str = "none"
    preroute_score: float = 0.0
    prefetch_wait_ms: float = 0.0
    prefetch_hit: bool = False
    skill_load_ms: float = 0.0
    portfolio_bounce_ms: float = 0.0
    quote_fetch_ms: float = 0.0
    a2ui_emit_ms: float = 0.0
    cost_usd_est: float = 0.0
    billing_lane: str = "gsu_dedicated"
    billing_project: str = "unavailable"
    billing_sku: str = "unavailable"
    usage_reservation_id: str | None = None
    usage_owner_id: str | None = None
    usage_settled: bool = False
    terminal_observed: bool = False
    context_usage_events: list[dict[str, Any]] = field(default_factory=list)

    def begin_agent(self) -> None:
        if self.agent_started_at is None:
            self.agent_started_at = time.perf_counter()

    def begin_model_call(self, request: Any) -> None:
        now = time.perf_counter()
        if self.first_model_call_ms is None:
            self.first_model_call_ms = _ms_since(self.started_at, now)
            self.first_model_call_at = now
        self.model_calls += 1
        if self.model_id == "unavailable":
            candidate_model_id = str(getattr(request, "model", "") or "").strip()
            if _MODEL_ID_PATTERN.fullmatch(candidate_model_id):
                self.model_id = candidate_model_id
        if self.thinking_level == "unavailable":
            config = getattr(request, "config", None)
            thinking_config = getattr(config, "thinking_config", None)
            level = getattr(thinking_config, "thinking_level", None)
            level = getattr(level, "value", level)
            self.thinking_level = str(level or "provider_default").upper()
        if self.pending_model_call_starts is None:
            self.pending_model_call_starts = []
        self.pending_model_call_starts.append(now)
        self.model_step_started_at = now
        config = getattr(request, "config", None)
        self._observe_billing_request(request, config)
        # A count is cheap and carries nothing private; it shows how many tools every
        # model step is asked to weigh (the sizes below stay behind the detailed switch).
        tool_entries = getattr(config, "tools", None) or []
        declared_names = [
            str(getattr(decl, "name", "") or "")
            for tool in tool_entries
            for decl in (getattr(tool, "function_declarations", None) or [])
        ]
        self.tools_peak = max(self.tools_peak or 0, len(declared_names))
        if declared_names:
            # Authored tool declaration names only; proves tool-prefix stability across turns.
            self.tools_schema_hash = hashlib.sha256(
                "\n".join(declared_names).encode("utf-8")
            ).hexdigest()[:12]
        detail_flag = os.getenv(_DETAILED_TIMING_ENV, "").strip().lower()
        if detail_flag in {"0", "false", "no"}:
            return
        if detail_flag != "1":
            from hushh_mcp.runtime_settings import pod_mode

            if not pod_mode():
                return
        else:
            environment = os.getenv("HUSHH_DEPLOY_ENV", "").strip().lower()
            runtime_environment = os.getenv("ENVIRONMENT", "").strip().lower()
            if (
                environment not in {"uat", "development", "dev", "test"}
                or runtime_environment != environment
            ):
                return

        contents = getattr(request, "contents", None) or []
        system_instruction = getattr(config, "system_instruction", None)
        instruction_chars = len(_request_text(system_instruction))
        history_chars = sum(
            len(_request_text(part))
            for content in contents
            for part in (getattr(content, "parts", None) or [])
        )
        # Tool declarations contain authored schemas only. ``google.genai`` truncates
        # ``repr()`` on large ``Tool`` lists (~3-6k chars), hiding ~100k+ chars of
        # function declarations; serialize declarations via ``model_dump_json`` so
        # telemetry accurately reflects actual billed schema payload size.
        schema_chars = _tool_schema_chars(tool_entries)
        self.prompt_chars_peak = max(self.prompt_chars_peak or 0, instruction_chars + history_chars)
        self.tool_schema_chars_peak = max(self.tool_schema_chars_peak or 0, schema_chars)
        self.history_items_peak = max(self.history_items_peak or 0, len(contents))

    def finish_model_call(self, response: Any = None) -> None:
        starts = self.pending_model_call_starts
        if starts:
            started_at = starts.pop(0)
            self.model_call_total_ms += (time.perf_counter() - started_at) * 1000
        step_started = self.model_step_started_at
        if step_started is not None and not getattr(response, "partial", False):
            self.model_step_started_at = None
            if len(self.model_steps_ms) < _MAX_TIMED_STEPS:
                self.model_steps_ms.append(round((time.perf_counter() - step_started) * 1000))
        self.record_usage_metadata(getattr(response, "usage_metadata", None))

    def _observe_billing_request(self, request: Any, config: Any) -> None:
        """Record GSU vs PAYG spillover billing lane from request metadata."""
        from hushh_mcp.services.one_usage_allowance_service import (
            normalize_billing_lane,
            resolve_billing_sku,
        )

        if self.billing_lane == "owner_byok":
            self.billing_sku = resolve_billing_sku(
                model=self.model_id, billing_lane="owner_byok", surface="text_chat"
            )
            return
        http_opts = getattr(config, "http_options", None)
        headers = getattr(http_opts, "headers", None)
        req_type = None
        if isinstance(headers, dict):
            for key, value in headers.items():
                if str(key).lower() == "x-vertex-ai-llm-request-type":
                    req_type = str(value or "").strip()
                    break
        explicit_lane = getattr(request, "billing_lane", None) or req_type
        lane = normalize_billing_lane(
            str(explicit_lane) if explicit_lane else self.billing_lane,
            surface="text_chat",
        )
        self.billing_lane = lane
        if self.billing_project == "unavailable":
            candidate_project = (
                str(getattr(request, "vertex_project", "") or "").strip()
                or str(os.getenv("GOOGLE_CLOUD_PROJECT") or "").strip()
                or str(os.getenv("GCP_PROJECT_ID") or "").strip()
            )
            if candidate_project and len(candidate_project) <= 64:
                self.billing_project = candidate_project
        self.billing_sku = resolve_billing_sku(
            model=self.model_id, billing_lane=lane, surface="text_chat"
        )

    def _observe_billing_usage_traffic_type(self, usage: Any) -> None:
        """Upgrade billing_lane from Vertex response usage_metadata.traffic_type."""
        if self.billing_lane == "owner_byok":
            return
        traffic = _usage_field(usage, "traffic_type")
        traffic_val = str(getattr(traffic, "value", traffic) or "").strip().upper()
        if not traffic_val:
            return
        from hushh_mcp.services.one_usage_allowance_service import resolve_billing_sku

        if "PROVISIONED" in traffic_val or "DEDICATED" in traffic_val:
            self.billing_lane = "gsu_dedicated"
        elif "ON_DEMAND" in traffic_val or "SHARED" in traffic_val or "PAYG" in traffic_val:
            self.billing_lane = "payg_spillover"
        self.billing_sku = resolve_billing_sku(
            model=self.model_id,
            billing_lane=self.billing_lane,  # type: ignore[arg-type]
            surface="text_chat",
        )

    def settle_usage_ledger(self) -> None:
        """Settle exact post-turn usage into the reconciled allowance ledger once."""
        if self.usage_settled:
            return
        if not self.usage_reservation_id and not (self.usage_owner_id and self.usage_calls > 0):
            return
        self.usage_settled = True
        try:
            from hushh_mcp.services.one_usage_allowance_service import (
                MICROUSD_PER_USD,
                get_usage_allowance_service,
            )

            svc = get_usage_allowance_service()
            if self.usage_reservation_id and self.usage_calls <= 0 and self.model_calls <= 0:
                svc.release_reservation_sync(self.usage_reservation_id)
                return
            actual_microusd = (
                round(self.computed_cost_usd_est() * MICROUSD_PER_USD)
                if self.billing_lane != "owner_byok"
                else 0
            )
            svc.settle_turn_sync(
                reservation_id=self.usage_reservation_id,
                user_id=self.usage_owner_id,
                surface="text_chat",
                project=self.billing_project
                if self.billing_project != "unavailable"
                else "unknown",
                model=self.model_id if self.model_id != "unavailable" else "gemini-helium",
                billing_lane=self.billing_lane,
                owner_byok=self.billing_lane == "owner_byok",
                prompt_tokens=self.prompt_tokens,
                cached_tokens=self.cached_tokens,
                output_tokens=self.output_tokens,
                thoughts_tokens=self.thoughts_tokens,
                actual_microusd=actual_microusd,
            )
        except Exception:  # noqa: BLE001 - ledger write must never fail a completed turn
            logger.warning("one_agent_chat_usage_settle_failed")

    def record_usage_metadata(self, usage: Any) -> None:
        """Accumulate content-free Gemini/provider token and cache-hit counters."""
        if usage is None:
            return
        self._observe_billing_usage_traffic_type(usage)
        prompt = _non_negative_int(_usage_field(usage, "prompt_token_count"))
        cached = _non_negative_int(_usage_field(usage, "cached_content_token_count"))
        output = _non_negative_int(_usage_field(usage, "candidates_token_count"))
        thoughts = _non_negative_int(_usage_field(usage, "thoughts_token_count"))
        total = _non_negative_int(_usage_field(usage, "total_token_count"))
        if all(v is None for v in (prompt, cached, output, thoughts, total)):
            return
        self.usage_calls += 1
        if prompt is not None:
            self.prompt_tokens += prompt
        if cached is not None:
            self.cached_tokens += cached
        if output is not None:
            self.output_tokens += output
        if thoughts is not None:
            self.thoughts_tokens += thoughts
        if total is not None:
            self.total_tokens += total
        elif prompt is not None or output is not None or thoughts is not None:
            self.total_tokens += (prompt or 0) + (output or 0) + (thoughts or 0)

    def observe(self, event: BaseEvent) -> None:
        self.events += 1
        event_type = getattr(event, "type", None)
        if self.first_visible_at is None and event_type in _FIRST_VISIBLE_EVENT_TYPES:
            self.first_visible_at = time.perf_counter()
        if self.first_activity_at is None and event_type in {
            EventType.ACTIVITY_SNAPSHOT,
            EventType.ACTIVITY_DELTA,
        }:
            self.first_activity_at = time.perf_counter()
        if self.first_answer_token_at is None and event_type == EventType.TEXT_MESSAGE_CONTENT:
            self.first_answer_token_at = time.perf_counter()
        if event_type == EventType.RUN_ERROR:
            self.terminal_observed = True
            self.outcome = OUTCOME_ERROR
            self.error_class = _error_class(getattr(event, "code", None))
            self.error_code = _error_code(getattr(event, "code", None))
        elif event_type == EventType.RUN_FINISHED:
            self.terminal_observed = True
        if event_type != EventType.TOOL_CALL_START:
            return
        if self.first_tool_call_at is None:
            self.first_tool_call_at = time.perf_counter()
        self.tool_calls += 1
        tool_name = str(getattr(event, "tool_call_name", "") or "")
        if tool_name.startswith(_SPECIALIST_TOOL_PREFIX):
            self.specialist_calls += 1

    def observe_native(self, event: Any) -> None:
        """Count one event of the native private chat stream. Reads no text."""
        self.events += 1
        now = time.perf_counter()
        if getattr(event, "error_code", None) or getattr(event, "error_message", None):
            self.outcome = OUTCOME_ERROR
            self.error_class = "model"
        for part in getattr(getattr(event, "content", None), "parts", None) or ():
            call = getattr(part, "function_call", None)
            if call is not None and not getattr(event, "partial", False):
                if self.first_tool_call_at is None:
                    self.first_tool_call_at = now
                self.tool_calls += 1
                if str(getattr(call, "name", "") or "").startswith(_SPECIALIST_TOOL_PREFIX):
                    self.specialist_calls += 1
            answer = bool(getattr(part, "text", None)) and not getattr(part, "thought", False)
            if answer and getattr(event, "author", None) != "user":
                if self.first_answer_token_at is None:
                    self.first_answer_token_at = now
                if self.first_visible_at is None:
                    self.first_visible_at = now

    def request_build_ms(self) -> int | None:
        """Agent start to first model call: instruction, history, tools, discovery."""
        if self.agent_started_at is None or self.first_model_call_at is None:
            return None
        return _ms_since(self.agent_started_at, self.first_model_call_at)

    def request_build_other_ms(self) -> int | None:
        """Request build time no labelled step accounts for."""
        total = self.request_build_ms()
        if total is None:
            return None
        labelled = (
            self.instruction_ms
            + self.connector_discovery_ms
            + self.workspace_settle_ms
            + self.pre_model_write_ms
        )
        return max(0, round(total - labelled))

    def session_other_ms(self) -> int | None:
        session_ms = _ms_since(self.started_at, self.agent_started_at)
        if session_ms is None:
            return None
        measured = round(
            self.pre_stream_ms
            + self.session_read_ms
            + self.session_decrypt_ms
            + self.session_append_ms
            + self.session_persistence_ms
        )
        return max(0, session_ms - measured)

    def set_finance_preroute(self, *, route: str, score: float, elapsed_ms: float) -> None:
        """Record bounded, content-free local semantic pre-router telemetry."""
        normalized_route = str(route or "").strip()
        self.preroute_route = (
            normalized_route if normalized_route in FINANCE_PREROUTE_ROUTES else "none"
        )
        try:
            bounded_score = float(score)
        except (TypeError, ValueError):
            bounded_score = 0.0
        self.preroute_score = min(1.0, max(0.0, bounded_score))
        try:
            bounded_ms = float(elapsed_ms)
        except (TypeError, ValueError):
            bounded_ms = 0.0
        self.preroute_ms = max(0.0, bounded_ms)

    def record_tool_step(self, name: str, elapsed_ms: int) -> None:
        if len(self.tool_steps) < _MAX_TIMED_STEPS:
            self.tool_steps.append((name, elapsed_ms))

    def record_stage(self, stage: str, elapsed_ms: float) -> None:
        """Add one timed stage. An unknown name is dropped, so no other text can be logged."""
        if stage in TURN_STAGES:
            count, total = self.stages.get(stage, (0, 0.0))
            self.stages[stage] = (count + 1, total + max(0.0, float(elapsed_ms)))

    def step_snapshot(self) -> str:
        """``model_steps_ms=3511,3383 tool_steps_ms=calendar_events:402 stages_ms=...``."""
        overrides = (f"{kind}:{count}" for kind, count in self.semantic_overrides.items())
        stages = (f"{name}:{round(ms)}/{count}" for name, (count, ms) in self.stages.items())
        return (
            f"model_steps_ms={','.join(map(str, self.model_steps_ms)) or 'none'} "
            f"tool_steps_ms={','.join(f'{name}:{ms}' for name, ms in self.tool_steps) or 'none'} "
            f"stages_ms={','.join(stages) or 'none'} "
            f"semantic_overrides={','.join(overrides) or 'none'}"
        )

    def set_thinking_level(self, level: str) -> None:
        """Record a bounded enum thinking level without logging free-form text."""
        normalized = str(level or "").strip().upper()
        if normalized in _ALLOWED_THINKING_LEVELS:
            self.thinking_level = normalized

    def record_finance_stage(self, stage: str, elapsed_ms: float) -> None:
        """Accumulate a content-free Finance stage duration in milliseconds."""
        attr = _FINANCE_STAGE_FIELDS.get(str(stage or "").strip())
        if attr is None:
            return
        try:
            delta = max(0.0, float(elapsed_ms))
        except (TypeError, ValueError):
            return
        setattr(self, attr, getattr(self, attr) + delta)

    def record_prefetch_outcome(self, *, wait_ms: float = 0.0, hit: bool = False) -> None:
        """Accumulate speculative read-only prefetch wait duration and hit flag."""
        try:
            self.prefetch_wait_ms += max(0.0, float(wait_ms))
        except (TypeError, ValueError):
            pass
        if hit:
            self.prefetch_hit = True

    def computed_cost_usd_est(self) -> float:
        """Return explicit or token-estimated turn cost in USD (strictly numeric)."""
        if isinstance(self.cost_usd_est, (int, float)) and self.cost_usd_est > 0.0:
            return round(max(0.0, float(self.cost_usd_est)), 6)
        if self.usage_calls <= 0:
            return 0.0
        return _estimate_turn_cost_usd(
            model_id=self.model_id,
            prompt_tokens=self.prompt_tokens,
            cached_tokens=self.cached_tokens,
            output_tokens=self.output_tokens,
            thoughts_tokens=self.thoughts_tokens,
        )

    def finance_telemetry_snapshot(self) -> dict[str, Any]:
        """Return strictly numeric/enum-bounded Finance telemetry counters."""
        safe_route = (
            self.preroute_route if self.preroute_route in FINANCE_PREROUTE_ROUTES else "none"
        )
        safe_thinking = (
            self.thinking_level
            if self.thinking_level in _ALLOWED_THINKING_LEVELS
            else "UNAVAILABLE"
        )
        cache_hit_pct = (
            round((self.cached_tokens / self.prompt_tokens) * 100.0, 1)
            if self.usage_calls > 0 and self.prompt_tokens > 0
            else None
        )
        return {
            "preroute_ms": round(max(0.0, self.preroute_ms), 2),
            "preroute_route": safe_route,
            "preroute_score": round(min(1.0, max(0.0, self.preroute_score)), 4),
            "prefetch_wait_ms": round(max(0.0, self.prefetch_wait_ms), 2),
            "prefetch_hit": bool(self.prefetch_hit),
            "skill_load_ms": round(max(0.0, self.skill_load_ms), 2),
            "portfolio_bounce_ms": round(max(0.0, self.portfolio_bounce_ms), 2),
            "quote_fetch_ms": round(max(0.0, self.quote_fetch_ms), 2),
            "a2ui_emit_ms": round(max(0.0, self.a2ui_emit_ms), 2),
            "thinking_level": safe_thinking,
            "cost_usd_est": self.computed_cost_usd_est(),
            "model_calls": self.model_calls,
            "prompt_tokens": self.prompt_tokens if self.usage_calls > 0 else 0,
            "cached_tokens": self.cached_tokens if self.usage_calls > 0 else 0,
            "cache_hit_pct": cache_hit_pct,
            "output_tokens": self.output_tokens if self.usage_calls > 0 else 0,
            "thoughts_tokens": self.thoughts_tokens if self.usage_calls > 0 else 0,
        }

    def log(self) -> None:
        completed_at = time.perf_counter()
        pending_model_calls = self.pending_model_call_starts or []
        # A missing after-model callback leaves model_call_total_ms at zero.
        # This is wall time since the before-model callback, including any
        # bridge unwind; it does not identify the provider as the cause.
        model_inflight_ms = round(
            sum(max(0.0, completed_at - started_at) for started_at in pending_model_calls) * 1000
        )
        uncached_prompt_tokens = (
            max(0, self.prompt_tokens - self.cached_tokens) if self.usage_calls > 0 else None
        )
        cache_hit_pct = (
            round((self.cached_tokens / self.prompt_tokens) * 100.0, 1)
            if self.usage_calls > 0 and self.prompt_tokens > 0
            else None
        )
        finance_snapshot = self.finance_telemetry_snapshot()
        self.cost_usd_est = finance_snapshot["cost_usd_est"]
        self.settle_usage_ledger()
        _attach_finance_span_attributes(finance_snapshot)
        from api.middlewares.observability import get_request_id

        logger.info(
            "one_agent_chat_turn_complete head=%s run=%s first_visible_ms=%s "
            "first_activity_ms=%s first_answer_token_ms=%s first_tool_call_ms=%s elapsed_ms=%s "
            "first_model_call_ms=%s session_ms=%s request_build_ms=%s instruction_ms=%s "
            "connector_discovery_ms=%s session_read_ms=%s session_decrypt_ms=%s "
            "session_append_ms=%s session_persistence_ms=%s session_other_ms=%s "
            "session_read_count=%s session_decrypt_count=%s session_append_count=%s "
            "session_persistence_count=%s process_turn=%s path_warmed=%s "
            "model_calls=%s model_call_total_ms=%s model_inflight_calls=%s model_inflight_ms=%s "
            "model_id=%s thinking_level=%s "
            "prompt_chars_peak=%s tool_schema_chars_peak=%s history_items_peak=%s "
            "events=%s tool_calls=%s specialist_calls=%s outcome=%s error_class=%s "
            "error_code=%s tools_peak=%s tools_schema_hash=%s "
            "prompt_tokens=%s cached_tokens=%s uncached_prompt_tokens=%s cache_hit_pct=%s "
            "output_tokens=%s thoughts_tokens=%s total_tokens=%s "
            "preroute_ms=%s preroute_route=%s preroute_score=%.3f prefetch_wait_ms=%s "
            "prefetch_hit=%s skill_load_ms=%s portfolio_bounce_ms=%s quote_fetch_ms=%s "
            "a2ui_emit_ms=%s cost_usd_est=%.6f billing_lane=%s billing_sku=%s "
            "request_id=%s container_mem_mb=%s pre_stream_ms=%s "
            "workspace_settle_ms=%s pre_model_write_ms=%s pre_model_write_count=%s "
            "session_write_skipped_count=%s request_build_other_ms=%s %s",
            self.head,
            self.run,
            _ms_since(self.started_at, self.first_visible_at),
            _ms_since(self.started_at, self.first_activity_at),
            _ms_since(self.started_at, self.first_answer_token_at),
            _ms_since(self.started_at, self.first_tool_call_at),
            _ms_since(self.started_at, completed_at),
            self.first_model_call_ms,
            _ms_since(self.started_at, self.agent_started_at),
            self.request_build_ms(),
            round(self.instruction_ms),
            round(self.connector_discovery_ms),
            round(self.session_read_ms),
            round(self.session_decrypt_ms),
            round(self.session_append_ms),
            round(self.session_persistence_ms),
            self.session_other_ms(),
            self.session_read_count,
            self.session_decrypt_count,
            self.session_append_count,
            self.session_persistence_count,
            self.process_turn,
            str(self.path_warmed).lower(),
            self.model_calls,
            round(self.model_call_total_ms),
            len(pending_model_calls),
            model_inflight_ms,
            self.model_id,
            self.thinking_level,
            self.prompt_chars_peak,
            self.tool_schema_chars_peak,
            self.history_items_peak,
            self.events,
            self.tool_calls,
            self.specialist_calls,
            self.outcome,
            self.error_class,
            self.error_code,
            self.tools_peak,
            self.tools_schema_hash,
            self.prompt_tokens if self.usage_calls > 0 else None,
            self.cached_tokens if self.usage_calls > 0 else None,
            uncached_prompt_tokens,
            cache_hit_pct,
            self.output_tokens if self.usage_calls > 0 else None,
            self.thoughts_tokens if self.usage_calls > 0 else None,
            self.total_tokens if self.usage_calls > 0 else None,
            round(finance_snapshot["preroute_ms"]),
            finance_snapshot["preroute_route"],
            float(finance_snapshot["preroute_score"]),
            round(finance_snapshot["prefetch_wait_ms"]),
            str(finance_snapshot["prefetch_hit"]).lower(),
            round(finance_snapshot["skill_load_ms"]),
            round(finance_snapshot["portfolio_bounce_ms"]),
            round(finance_snapshot["quote_fetch_ms"]),
            round(finance_snapshot["a2ui_emit_ms"]),
            float(finance_snapshot["cost_usd_est"]),
            self.billing_lane,
            self.billing_sku,
            get_request_id() or "-",
            current_memory_mb(),
            round(self.pre_stream_ms),
            round(self.workspace_settle_ms),
            round(self.pre_model_write_ms),
            self.pre_model_write_count,
            self.session_write_skipped_count,
            self.request_build_other_ms(),
            self.step_snapshot(),
        )


def resume_as_confirmation_results(input: RunAgentInput) -> RunAgentInput:
    """Translate AG-UI resume entries into the tool results ag_ui_adk consumes.

    The installed bridge ignores ``RunAgentInput.resume``. Only an unanswered
    ``adk_request_confirmation`` call already in this thread's messages is
    admitted, and only a boolean reaches ADK. This is not approval: the action
    ledger still authorizes every connector dispatch with its exact receipt.
    """
    entries = list(input.resume or [])
    if not entries:
        return input
    answered = {
        getattr(message, "tool_call_id", None)
        for message in input.messages
        if getattr(message, "role", None) == "tool"
    }
    pending = {
        call.id
        for message in input.messages
        if getattr(message, "role", None) == "assistant"
        for call in (getattr(message, "tool_calls", None) or [])
        if call.function.name == "adk_request_confirmation" and call.id not in answered
    }
    results = []
    for entry in entries[:32]:
        if entry.interrupt_id not in pending:
            continue
        pending.discard(entry.interrupt_id)
        payload = entry.payload if isinstance(entry.payload, dict) else {}
        confirmed = entry.status == "resolved" and payload.get("confirmed") is True
        results.append(
            ToolMessage(
                id=f"resume-{uuid4().hex}",
                role="tool",
                tool_call_id=entry.interrupt_id,
                content=json.dumps({"confirmed": confirmed}),
            )
        )
    return input.model_copy(update={"messages": [*input.messages, *results], "resume": None})


def with_review_interrupts(event: BaseEvent, review_call_ids: list[str]) -> BaseEvent:
    """Mark a run that paused on connector review as an AG-UI interrupt."""
    if event.type != EventType.RUN_FINISHED or not review_call_ids:
        return event
    return event.model_copy(
        update={
            "outcome": RunFinishedInterruptOutcome(
                interrupts=[
                    Interrupt(id=call_id, reason="mcp_call_review", tool_call_id=call_id)
                    for call_id in dict.fromkeys(review_call_ids)
                ]
            )
        }
    )


class TimedADKAgent(ADKAgent):
    """``ADKAgent`` that logs one timing line per run for the labelled head."""

    head: str = HEAD_UNLABELED
    # Called once, from the background run, when a turn whose client had already
    # disconnected settles. Only authenticated One turns are watched.
    detached_turn_hook: DetachedTurnHook | None = None
    # Called silently from the background run after the stream finishes, while the
    # request chat key is still retained, for non-blocking post-turn persistence
    # (e.g. encrypted rolling-horizon digest updates without ever pausing the chat).
    post_turn_hook: DetachedTurnHook | None = None

    def _turn_owner_and_thread(self, input: RunAgentInput) -> tuple[str, str] | None:
        if self.head != HEAD_ONE:
            return None
        state = input.state if isinstance(input.state, dict) else {}
        owner_id = str(state.get("hussh:user_id") or "").strip()
        conversation_id = str(input.thread_id or "").strip()
        if not owner_id or owner_id.startswith(_ANONYMOUS_OWNER_PREFIX) or not conversation_id:
            return None
        return owner_id, conversation_id

    def _detach_watch(self, input: RunAgentInput) -> DetachWatch | None:
        if self.head != HEAD_ONE or self.detached_turn_hook is None:
            return None
        forwarded = input.forwarded_props if isinstance(input.forwarded_props, dict) else {}
        if forwarded.get(NOTIFY_ON_DETACH_PROP) is not True:
            return None
        identity = self._turn_owner_and_thread(input)
        if identity is None:
            return None
        return DetachWatch(owner_id=identity[0], conversation_id=identity[1])

    def _default_run_config(self, input: RunAgentInput):
        from hushh_mcp.hushh_adk.telemetry import private_telemetry

        config = super()._default_run_config(input)
        config.telemetry = private_telemetry()
        return config

    @classmethod
    def from_app(cls, app: Any, *, head: str, **kwargs: Any) -> TimedADKAgent:
        """Build the agent from an ADK ``App`` and label it with ``head``.

        ``ADKAgent.from_app`` constructs through ``cls(...)``, so the instance is
        already a ``TimedADKAgent``. The label is set right after construction
        because ``ADKAgent`` is a plain class, not a frozen model.
        """
        instance = cast("TimedADKAgent", super().from_app(app, **kwargs))
        instance.head = head
        return instance

    def _mcp_turn_resources(self, conversation_id: str, *, owner_id, configurations):
        return mcp_turn_scope(conversation_id, owner_id=owner_id, configurations=configurations)

    async def run(self, input: RunAgentInput) -> AsyncGenerator[BaseEvent, None]:
        timing = TurnTiming(
            head=self.head,
            run=run_label(input),
            started_at=time.perf_counter(),
            process_turn=next(_PROCESS_TURNS),
            path_warmed=_TURN_PATH_WARMED.is_set(),
        )
        from hushh_mcp.one_adk.finance_market_tools import (
            enter_turn_quote_snapshot,
            reset_turn_quote_snapshot,
        )

        timing_context = _CURRENT_TURN.set(timing)
        quote_snapshot_context = enter_turn_quote_snapshot()
        # Set before the bridge starts its background task, which copies this
        # context and so shares the same watch object.
        detach_watch = self._detach_watch(input)
        detach_context = _CURRENT_DETACH.set(detach_watch)
        turn_identity_context = _CURRENT_TURN_IDENTITY.set(self._turn_owner_and_thread(input))
        interrupted = False
        queued_key: queued_input.RunKey | None = None
        private_call_ids: set[str] = set()
        confirmations = ConfirmationWireProjection()
        summary_replays = ThoughtSummaryReplayFilter()
        try:
            # Judged on the request as received: translating a resume below
            # rewrites its messages.
            new_user_turn = self.head == HEAD_ONE and _is_new_user_turn(input)
            if self.head == HEAD_ONE:
                input = resume_as_confirmation_results(input)
                private_call_ids.update(governed_call_ids(input.messages))
            state = input.state if isinstance(input.state, dict) else {}
            owner_from_state = str(state.get("hussh:user_id") or "").strip()
            if (
                self.head == HEAD_ONE
                and owner_from_state
                and not owner_from_state.startswith(_ANONYMOUS_OWNER_PREFIX)
            ):
                timing.usage_owner_id = owner_from_state
            if isinstance(state.get("temp:hussh:usage_reservation_id"), str):
                timing.usage_reservation_id = state["temp:hussh:usage_reservation_id"]
            if state.get("temp:hussh:usage_owner_byok") is True:
                timing.billing_lane = "owner_byok"
            elif isinstance(state.get("temp:hussh:usage_billing_lane"), str):
                timing.billing_lane = state["temp:hussh:usage_billing_lane"]
            if isinstance(state.get("temp:hussh:usage_billing_project"), str):
                timing.billing_project = state["temp:hussh:usage_billing_project"]
            if (
                self.head == HEAD_ONE
                and timing.usage_owner_id
                and not timing.usage_reservation_id
                and state.get("temp:hussh:usage_enforced") is True
            ):
                from hushh_mcp.services.one_usage_allowance_service import (
                    ONE_ALLOWANCE_EXHAUSTED_CODE,
                    ONE_HIGH_DEMAND_CODE,
                    get_usage_allowance_service,
                )

                try:
                    reserve = await get_usage_allowance_service().reserve_turn(
                        user_id=timing.usage_owner_id,
                        surface="text_chat",
                        project=(
                            timing.billing_project
                            if timing.billing_project != "unavailable"
                            else "unknown"
                        ),
                        model=(
                            timing.model_id if timing.model_id != "unavailable" else "gemini-helium"
                        ),
                        billing_lane=timing.billing_lane,
                        owner_byok=timing.billing_lane == "owner_byok",
                        require_verified_phone=bool(
                            state.get("temp:hussh:usage_require_verified_phone", False)
                        ),
                    )
                except Exception:  # noqa: BLE001 - missing tables/storage faults must never block user turns
                    logger.warning("one_agent_chat_usage_reserve_failed")
                    reserve = None
                if reserve is not None:
                    if not reserve.admitted:
                        err_event = (
                            ONE_HIGH_DEMAND_RUN_ERROR
                            if reserve.code == ONE_HIGH_DEMAND_CODE
                            else ONE_ALLOWANCE_EXHAUSTED_RUN_ERROR
                            if reserve.code == ONE_ALLOWANCE_EXHAUSTED_CODE
                            else ONE_HIGH_DEMAND_RUN_ERROR
                        )
                        timing.observe(err_event)
                        yield err_event
                        return
                    timing.usage_reservation_id = reserve.reservation_id
                    timing.billing_lane = reserve.billing_lane
                    timing.billing_sku = reserve.sku
            if new_user_turn:
                owner = str(state.get("hussh:user_id") or "")
                if owner and not owner.startswith(_ANONYMOUS_OWNER_PREFIX):
                    # Before the run, so a review this turn issues is never touched.
                    await supersede_unanswered_reviews(owner, str(input.thread_id or ""))
            configurations = consume_turn_configurations(
                state,
                owner_id=str(state.get("hussh:user_id") or ""),
                conversation_id=input.thread_id,
            )
            async with (
                queued_input.run_scope(
                    str(state.get("hussh:user_id") or "") if self.head == HEAD_ONE else "",
                    str(input.thread_id or ""),
                    str(input.run_id or ""),
                    accepting=queued_input.clubbing_admitted(state, resuming=_is_resume(input)),
                ) as queued_key,
                pending_resume_scope(state.get("temp:hussh:mcp_approval")),
                self._mcp_turn_resources(
                    input.thread_id,
                    owner_id=str(state.get("hussh:user_id") or "") or None,
                    configurations=configurations,
                ),
                aclosing(super().run(input)) as run,
            ):
                async for event in run:
                    while timing.context_usage_events:
                        yield CustomEvent(
                            name="hussh.chat_context_usage",
                            value=timing.context_usage_events.pop(0),
                        )
                    event = normalize_history_error(event)
                    events = confirmations.project(event) if self.head == HEAD_ONE else [event]
                    for event in events:
                        if self.head == HEAD_ONE:
                            event = with_review_interrupts(event, confirmations.review_call_ids)
                            event = redact_drive_wire_event(event, private_call_ids)
                            if event is None:
                                continue
                        timing.observe(event)
                        if timing.terminal_observed and detach_watch is not None:
                            detach_watch.resolved.set()
                        projected = (
                            public_event(event, allow_thought_summary=self.head == HEAD_ONE)
                            if self.head in (HEAD_ONE, HEAD_INTRO)
                            else event
                        )
                        if projected is not None and summary_replays.admit(projected):
                            if event_carries_chat_key(projected, current_chat_key_markers()):
                                # The key is never placed in state, prompts or tool
                                # results. If one ever reaches the wire, end the run
                                # rather than send it or silently drop an event.
                                logger.error("one.chat_key_stream_leak_blocked")
                                timing.outcome = OUTCOME_ERROR
                                timing.observe(CHAT_KEY_RUN_ERROR)
                                yield CHAT_KEY_RUN_ERROR
                                return
                            terminal = _is_terminal(projected)
                            if terminal and (notice := _queued_notice(queued_key, settled=True)):
                                yield notice
                            yield projected
                            if not terminal and (
                                notice := _queued_notice(queued_key, settled=False)
                            ):
                                yield notice
        except (asyncio.CancelledError, GeneratorExit):
            interrupted = True
            # Consumers commonly close immediately after the terminal event.
            # observe() runs before yield so that normal closure cannot replace
            # an emitted finish or error with a disconnect diagnosis.
            if not timing.terminal_observed and server_is_draining():
                # The stream guard sends the terminal event; this is not a
                # person leaving, so no detached-turn notice is due.
                timing.outcome = OUTCOME_SERVER_RESTARTING
            elif not timing.terminal_observed:
                timing.outcome = OUTCOME_CLIENT_DISCONNECT
                if detach_watch is not None:
                    detach_watch.consumer_detached = True
            if detach_watch is not None:
                detach_watch.resolved.set()
            raise
        except Exception as exc:
            # Otherwise the installed endpoint catches this exception and
            # serializes str(exception) into a second, unprojected RUN_ERROR.
            # Keep the failure terminal and content-free at this boundary.
            safe_error = safe_exception_event(exc)
            timing.observe(safe_error)
            if timing.error_class != "refusal":
                timing.error_class = "escaped_exception"
            if notice := _queued_notice(queued_key, settled=True):
                yield notice
            yield safe_error
        finally:
            if interrupted or timing.outcome in (OUTCOME_ERROR, OUTCOME_CLIENT_DISCONNECT):
                await self._release_execution(input)
            timing.log()
            if detach_watch is not None:
                detach_watch.resolved.set()
            # A finalizer may close this generator from another Context; one
            # failed reset must not skip the other.
            reset_turn_quote_snapshot(quote_snapshot_context)
            with contextlib.suppress(ValueError):
                _CURRENT_TURN_IDENTITY.reset(turn_identity_context)
            with contextlib.suppress(ValueError):
                _CURRENT_DETACH.reset(detach_context)
            with contextlib.suppress(ValueError):
                _CURRENT_TURN.reset(timing_context)

    async def _run_adk_in_background(self, *args: Any, **kwargs: Any) -> Any:
        """Keep the request's chat key alive until this background run settles.

        The bridge signals end-of-stream and then still closes the runner and
        writes the session (LRO id remap) in its ``finally``. Without a reference
        of its own the request could release the key between the two and the
        write would fail. The binding still has a hard ceiling in ``chat_key``.
        """
        with retain_request_chat_key():
            try:
                result = await super()._run_adk_in_background(*args, **kwargs)
            finally:
                # A reader that left never received the settlement; close the
                # inbox when the run itself ends so nothing waits in memory.
                queued_input.settle(queued_input.current_run())
            # Still inside the retained binding: hooks read/update the sealed
            # session silently after RUN_FINISHED with zero turn-blocking pause.
            await self._settle_post_turn()
            await self._settle_detached_turn()
            return result

    async def _settle_post_turn(self) -> None:
        """Run silent non-blocking post-turn persistence (e.g. rolling-horizon digest)."""
        hook = self.post_turn_hook
        identity = _CURRENT_TURN_IDENTITY.get()
        if hook is None or identity is None:
            return
        try:
            async with asyncio.timeout(DETACHED_TURN_HOOK_TIMEOUT_SECONDS):
                await hook(identity[0], identity[1])
        except Exception as exc:  # noqa: BLE001 - background hygiene never fails a completed turn
            logger.warning("one.post_turn_hook_failed kind=%s", _bridge_failure_kind((type(exc),)))

    async def _settle_detached_turn(self) -> None:
        """Hand a turn that finished after its client left to the completion hook.

        A consumer that is still attached receives the terminal event itself, so
        only a detached turn is handed over. The hook never raises into the run.
        """
        watch = _CURRENT_DETACH.get()
        hook = self.detached_turn_hook
        if watch is None or hook is None:
            return
        if not watch.resolved.is_set():
            # Settled first: let the reader deliver the answer or leave.
            with contextlib.suppress(TimeoutError):
                async with asyncio.timeout(CONSUMER_SETTLE_GRACE_SECONDS):
                    await watch.resolved.wait()
        if not watch.consumer_detached:
            return
        try:
            async with asyncio.timeout(DETACHED_TURN_HOOK_TIMEOUT_SECONDS):
                await hook(watch.owner_id, watch.conversation_id)
        except Exception as exc:  # noqa: BLE001 - a notice never fails the turn
            logger.warning(
                "one.detached_turn_hook_failed kind=%s", _bridge_failure_kind((type(exc),))
            )

    async def _release_execution(self, input: RunAgentInput) -> None:
        """Drop the bridge's execution entry for a run that ended in error or disconnect.

        The bridge keeps an execution registered after a run when the session
        still shows a pending tool call, so a resume can find it. A run that
        died between a function call and its response (a provider 504 mid
        tool loop, a client that went away) leaves exactly that shape behind and
        would hold one of the process-wide execution slots until it is stale
        (600 s by default). Nothing can resume such a run, so the slot is
        released here. Measured 2026-09-14: a handful of these locked the whole
        route with "Maximum concurrent executions (10) reached".
        """
        registry = getattr(self, "_active_executions", None)
        lock = getattr(self, "_execution_lock", None)
        if not isinstance(registry, dict) or lock is None:
            return
        try:
            user_id = self._get_user_id(input)
        except Exception:  # noqa: BLE001 - a run that never resolved its user holds no slot
            return
        key = (input.thread_id, user_id)
        try:
            async with lock:
                registry.pop(key, None)
        except Exception:  # noqa: BLE001 - never let slot release mask the run outcome
            logger.debug("one_agent_chat_execution_release_failed", exc_info=True)


def _is_terminal(event: BaseEvent) -> bool:
    return getattr(event, "type", None) in (EventType.RUN_FINISHED, EventType.RUN_ERROR)


def _is_resume(input: RunAgentInput) -> bool:
    """A confirmation or tool-result resume, which never takes queued input."""
    if getattr(input, "resume", None):
        return True
    messages = input.messages or []
    return bool(messages) and getattr(messages[-1], "role", None) == "tool"


def _is_new_user_turn(input: RunAgentInput) -> bool:
    """A typed message, not a resume or tool result answering a paused call."""
    if _is_resume(input):
        return False
    messages = input.messages or []
    return bool(messages) and getattr(messages[-1], "role", None) == "user"


def _queued_notice(key: queued_input.RunKey | None, *, settled: bool) -> CustomEvent | None:
    """Where queued messages landed, as ids only. Never message text."""
    if key is None:
        return None
    if settled:
        settlement = queued_input.settle(key)
        joined, returned = settlement.delivered, settlement.returned
        if not joined and not returned:
            return None
    else:
        joined = tuple(
            queued_input.registry.take_announcements(key.owner_id, key.conversation_id, key.run_id)
        )
        returned = ()
        if not joined:
            return None
    return CustomEvent(
        type=EventType.CUSTOM,
        name=queued_input.QUEUED_INPUT_EVENT,
        value=queued_input.queued_input_event_value(
            joined=joined, returned=returned, settled=settled
        ),
    )


def _request_text(value: Any) -> str:
    if isinstance(value, str):
        return value
    text = getattr(value, "text", None)
    if isinstance(text, str):
        return text
    parts = getattr(value, "parts", None)
    if not isinstance(parts, list):
        return ""
    return "".join(
        part_text for part in parts if isinstance((part_text := getattr(part, "text", None)), str)
    )


def mark_turn_path_warmed() -> None:
    """Record that this process already ran the One turn path once at startup."""
    _TURN_PATH_WARMED.set()


@contextlib.contextmanager
def native_turn_timing(run_id: str) -> Iterator[TurnTiming]:
    """Time one private chat turn that runs on ADK directly, then log its one line.

    Private agents do not go through ``TimedADKAgent``, so without this their turns
    leave no timing, prompt size or cache record at all. The clock starts when the
    request arrived, so work done before the reply stream opens is counted.
    """
    from api.middlewares.observability import get_request_trace_metadata

    now = time.perf_counter()
    request = get_request_trace_metadata()
    received_at = min(request.received_at, now) if request is not None else now
    timing = TurnTiming(
        head=HEAD_ONE,
        run=opaque_correlation_id(run_id),
        started_at=received_at,
        pre_stream_ms=(now - received_at) * 1000,
        process_turn=next(_PROCESS_TURNS),
        path_warmed=_TURN_PATH_WARMED.is_set(),
    )
    from hushh_mcp.one_adk.finance_market_tools import (
        enter_turn_quote_snapshot,
        reset_turn_quote_snapshot,
    )

    token = _CURRENT_TURN.set(timing)
    quote_token = enter_turn_quote_snapshot()
    try:
        yield timing
    except (asyncio.CancelledError, GeneratorExit):
        if timing.outcome == OUTCOME_FINISHED:
            timing.outcome = OUTCOME_CLIENT_DISCONNECT
        raise
    except Exception:
        timing.outcome = OUTCOME_ERROR
        timing.error_class = "escaped_exception"
        raise
    finally:
        # Measurement must never change the result of the turn.
        try:
            timing.log()
        except Exception:
            logger.warning("one_agent_chat_turn_timing_failed")
        # A finalizer may close the stream from another Context.
        reset_turn_quote_snapshot(quote_token)
        with contextlib.suppress(ValueError):
            _CURRENT_TURN.reset(token)


def record_instruction_build(elapsed_ms: float) -> None:
    """Add one runtime-instruction build to the current turn's timing line."""
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.instruction_ms += max(0.0, elapsed_ms)


def timed_one_before_agent(callback_context: Any) -> None:
    """Mark when ADK starts One: session loaded and the new message appended."""
    del callback_context
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.begin_agent()


def record_workspace_settle(elapsed_ms: float) -> None:
    """Add the turn-start connected-apps check to the current turn's timing line."""
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.workspace_settle_ms += max(0.0, elapsed_ms)


def record_connector_discovery(elapsed_ms: float) -> None:
    """Add one connector-catalog discovery to the current turn's timing line."""
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.connector_discovery_ms += max(0.0, elapsed_ms)


def record_session_phase(phase: str, elapsed_ms: float) -> None:
    """Add a privacy-safe encrypted-session phase duration to this turn."""
    timing = _CURRENT_TURN.get()
    if timing is None:
        return
    value = max(0.0, elapsed_ms)
    if phase == "write_skipped":
        timing.session_write_skipped_count += 1
        return
    if timing.agent_started_at is not None:
        # After agent start, only saves the first model call still waits on count.
        if timing.first_model_call_at is None and phase == "persistence":
            timing.pre_model_write_ms += value
            timing.pre_model_write_count += 1
        return
    if phase == "read":
        timing.session_read_ms += value
        timing.session_read_count += 1
    elif phase == "decrypt":
        timing.session_decrypt_ms += value
        timing.session_decrypt_count += 1
    elif phase == "append":
        timing.session_append_ms += value
        timing.session_append_count += 1
    elif phase == "persistence":
        timing.session_persistence_ms += value
        timing.session_persistence_count += 1


def record_chat_context_usage(value: dict[str, Any]) -> None:
    """Queue content-free model accounting for this run's existing SSE stream."""
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.context_usage_events.append(dict(value))


def current_turn_timing() -> TurnTiming | None:
    """Return the active TurnTiming for the current async context, if any."""
    return _CURRENT_TURN.get()


def set_turn_billing_context(
    *,
    billing_lane: str | None = None,
    billing_project: str | None = None,
    reservation_id: str | None = None,
    owner_id: str | None = None,
    owner_byok: bool = False,
) -> None:
    """Attach reconciled billing metadata to the active turn timing context."""
    timing = _CURRENT_TURN.get()
    if timing is None:
        return
    if owner_id:
        timing.usage_owner_id = owner_id
    if reservation_id:
        timing.usage_reservation_id = reservation_id
    if billing_project:
        timing.billing_project = billing_project
    if owner_byok:
        timing.billing_lane = "owner_byok"
    elif billing_lane:
        from hushh_mcp.services.one_usage_allowance_service import normalize_billing_lane

        timing.billing_lane = normalize_billing_lane(billing_lane, surface="text_chat")


def record_finance_preroute(*, route: str, score: float, elapsed_ms: float) -> None:
    """Record local ONNX semantic pre-router telemetry on the current turn."""
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.set_finance_preroute(route=route, score=score, elapsed_ms=elapsed_ms)


def record_finance_prefetch(*, wait_ms: float = 0.0, hit: bool = False) -> None:
    """Record speculative read-only prefetch wait/hit counters on the current turn."""
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.record_prefetch_outcome(wait_ms=wait_ms, hit=hit)


def record_finance_stage(stage: str, elapsed_ms: float) -> None:
    """Add a content-free Finance stage duration (ms) to the current turn."""
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.record_finance_stage(stage, elapsed_ms)


@contextlib.contextmanager
def turn_stage(stage: str) -> Iterator[None]:
    """Time one named stage of the current turn. Outside a turn it does nothing."""
    started_at = time.perf_counter()
    try:
        yield
    finally:
        timing = _CURRENT_TURN.get()
        if timing is not None:
            timing.record_stage(stage, (time.perf_counter() - started_at) * 1000)


def record_semantic_override(kind: str, count: int = 1) -> None:
    """Count one place where code stood in for a model's reading. Never any of the words.

    Logged on its own as well, because memory is also read and written outside a turn.
    """
    if kind not in SEMANTIC_OVERRIDES or count < 1:
        return
    logger.info("one.semantic_override kind=%s count=%d", kind, count)
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.semantic_overrides[kind] = timing.semantic_overrides.get(kind, 0) + count


def record_finance_thinking_level(level: str) -> None:
    """Record the bounded thinking level selected for the current turn."""
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.set_thinking_level(level)


@dataclass(frozen=True)
class _ModelPrice:
    """USD per 1M tokens: uncached input, cache-read input, output plus thinking."""

    input_per_m: float
    cached_per_m: float
    output_per_m: float


# Vertex AI standard tier, global endpoint, prompts up to 200K tokens, read on
# 2026-12-18 from https://cloud.google.com/vertex-ai/generative-ai/pricing.
# Each family lists (first UTC day the price applies, price), oldest first.
# Non-global endpoints are 10% higher; One chat runs on the global endpoint.
# Only the two supported text releases (plus the allowed Carbon receipt) are named
# here; the two-release policy forbids naming retired ids on code lines.
# Helium was read from the same page on 2026-12-26 and lists the same prices as Hydrogen.
_MODEL_PRICES: dict[str, tuple[tuple[date, _ModelPrice], ...]] = {
    "gemini-4-hydrogen": ((date.min, _ModelPrice(1.50, 0.075, 7.50)),),
    "gemini-helium": ((date.min, _ModelPrice(1.50, 0.075, 7.50)),),
    "gemini-4-carbon": ((date.min, _ModelPrice(4.00, 0.20, 20.00)),),
}
# An unrecognised or missing id is priced as the fleet text model, never as a
# cheaper tier, so the log cannot understate spend.
_DEFAULT_PRICED_MODEL = "gemini-4-hydrogen"


def _model_price(model_id: str, on: date) -> _ModelPrice:
    normalized = str(model_id or "").strip().lower()
    family = max(
        (name for name in _MODEL_PRICES if normalized.startswith(name)),
        key=len,
        default=_DEFAULT_PRICED_MODEL,
    )
    applicable = [price for since, price in _MODEL_PRICES[family] if since <= on]
    return applicable[-1]


def _estimate_turn_cost_usd(
    *,
    model_id: str,
    prompt_tokens: int,
    cached_tokens: int,
    output_tokens: int,
    thoughts_tokens: int,
    on: date | None = None,
) -> float:
    """Return per-turn USD model cost from numeric usage counters only.

    ``prompt_tokens`` includes ``cached_tokens``; cached tokens bill at the cache
    read rate and the rest at the input rate. Thinking bills as output.
    """
    price = _model_price(model_id, on or datetime.now(UTC).date())
    clamped_prompt = max(0, int(prompt_tokens))
    clamped_cached = min(clamped_prompt, max(0, int(cached_tokens)))
    uncached_prompt = max(0, clamped_prompt - clamped_cached)
    billed_output = max(0, int(output_tokens)) + max(0, int(thoughts_tokens))
    cost = (
        (uncached_prompt * price.input_per_m)
        + (clamped_cached * price.cached_per_m)
        + (billed_output * price.output_per_m)
    ) / 1_000_000.0
    return round(max(0.0, cost), 6)


def _attach_finance_span_attributes(snapshot: dict[str, Any]) -> None:
    """Attach strictly numeric/enum Finance stage metrics to the active OTel span."""
    try:
        from opentelemetry import trace

        span = trace.get_current_span()
        if span is None or not span.is_recording():
            return
        for key, value in snapshot.items():
            if value is None:
                continue
            span.set_attribute(f"hushh.finance.{key}", value)
    except Exception:  # noqa: BLE001 - best-effort telemetry must never fail a turn
        return


def _prune_turn_conditional_tools(callback_context: Any, llm_request: Any) -> None:
    """Prune tools whose preconditions are absent on this turn to cut schema noise."""
    tools_dict = getattr(llm_request, "tools_dict", None)
    config = getattr(llm_request, "config", None)
    if not isinstance(tools_dict, dict) or not tools_dict or config is None:
        return
    state = getattr(callback_context, "state", None)
    getter = getattr(state, "get", None)
    if not callable(getter):
        return

    drop: set[str] = set()
    if not getter("temp:hussh:gmail_information_request_workflow_id"):
        drop.add("open_gmail_information_request_reply")
    if getter("temp:one_execution_surface") == "typed_chat":
        if "run_app_action" in tools_dict:
            drop.add("propose_app_action")
        drop.add("open_screen")

    removed = [name for name in drop if name in tools_dict]
    if not removed:
        return
    for name in removed:
        tools_dict.pop(name, None)
    raw_tools = getattr(config, "tools", None)
    if not isinstance(raw_tools, list):
        return
    pruned_tools: list[Any] = []
    for entry in raw_tools:
        decls = getattr(entry, "function_declarations", None)
        if isinstance(decls, list):
            kept = [d for d in decls if getattr(d, "name", None) not in drop]
            if kept:
                entry.function_declarations = kept
                pruned_tools.append(entry)
        else:
            pruned_tools.append(entry)
    config.tools = pruned_tools


def timed_one_before_model(callback_context: Any, llm_request: Any) -> LlmResponse | None:
    """Preserve the external-read barrier and record privacy-safe request sizes."""
    drop_empty_history_parts(llm_request)
    drop_replayed_tool_placeholders(llm_request)
    render_text_attachments_for_model(llm_request)
    _prune_turn_conditional_tools(callback_context, llm_request)
    guarded_response = before_external_read_model(callback_context, llm_request)
    if guarded_response is not None:
        return guarded_response
    scope_email_workspace_tools(callback_context, llm_request)
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.begin_model_call(llm_request)
    return None


def _usage_field(usage: Any, field_name: str) -> Any:
    if isinstance(usage, dict):
        return usage.get(field_name)
    return getattr(usage, field_name, None)


def _non_negative_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if value >= 0 else None


def timed_one_after_model(_callback_context: Any, _llm_response: Any) -> None:
    """Finish provider timing and token/cache accounting on the final response."""
    if getattr(_llm_response, "partial", False):
        return
    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.finish_model_call(_llm_response)


def _sanitize_tool_name(tool: Any) -> str:
    raw = str(getattr(tool, "name", "") or "").strip()
    return raw if _SAFE_TOOL_NAME_PATTERN.fullmatch(raw) else "unknown"


def _sanitize_error_class(error: BaseException | None) -> str:
    if error is None:
        return "-"
    name = type(error).__name__
    return name if _SAFE_IDENTIFIER_PATTERN.fullmatch(name) else "Exception"


def _sanitize_tool_error_code(value: Any) -> str:
    if not isinstance(value, str):
        return "-"
    candidate = value.strip()
    if not candidate or not _SAFE_TOOL_ERROR_CODE_PATTERN.fullmatch(candidate):
        return "-"
    if _HEX_SECRET_PATTERN.fullmatch(candidate):
        return "-"
    return candidate


def _classify_tool_result(result: Any) -> tuple[str, str, str]:
    """Classify a tool return value into bounded (outcome, error_class, error_code).

    Never reads free-form text fields (message, detail, reason, body, content).
    """
    if not isinstance(result, dict):
        return TOOL_OUTCOME_OK, "-", "-"
    raw_status = str(result.get("status") or "").strip().lower()
    outcome: str | None = None
    if raw_status in _TOOL_DENIED_STATUSES:
        outcome = TOOL_OUTCOME_DENIED
    elif raw_status in _TOOL_UNAVAILABLE_STATUSES:
        outcome = TOOL_OUTCOME_UNAVAILABLE
    elif raw_status in _TOOL_CANCELLED_STATUSES:
        outcome = TOOL_OUTCOME_CANCELLED
    elif raw_status in _TOOL_ERROR_STATUSES:
        outcome = TOOL_OUTCOME_ERROR
    elif result.get("ok") is False:
        outcome = TOOL_OUTCOME_ERROR
    elif result.get("error") and raw_status not in {"ok", "success", "done"}:
        outcome = TOOL_OUTCOME_ERROR

    if outcome is None:
        return TOOL_OUTCOME_OK, "-", "-"

    code = _sanitize_tool_error_code(result.get("error_code"))
    if code == "-":
        code = _sanitize_tool_error_code(result.get("code"))
    if code == "-" and raw_status in (
        _TOOL_DENIED_STATUSES
        | _TOOL_UNAVAILABLE_STATUSES
        | _TOOL_CANCELLED_STATUSES
        | _TOOL_ERROR_STATUSES
    ):
        code = raw_status
    return outcome, "-", code


def _classify_tool_error(error: BaseException) -> tuple[str, str, str]:
    """Classify a raised tool exception into bounded (outcome, error_class, error_code)."""
    err_cls = _sanitize_error_class(error)
    err_code = _sanitize_tool_error_code(getattr(error, "code", None))
    if isinstance(error, asyncio.CancelledError):
        return TOOL_OUTCOME_CANCELLED, err_cls, err_code
    if isinstance(error, PermissionError):
        return TOOL_OUTCOME_DENIED, err_cls, err_code
    return TOOL_OUTCOME_ERROR, err_cls, err_code


def _sanitize_correlation_id(value: Any) -> str:
    if not isinstance(value, str):
        return "-"
    # Never shortened: the start of an over-long id could be the start of an email.
    candidate = value.strip()
    return candidate if _SAFE_CORRELATION_ID_PATTERN.fullmatch(candidate) else "-"


def _log_tool_outcome(
    *,
    tool: Any,
    outcome: str,
    latency_ms: int,
    error_class: str,
    error_code: str,
) -> None:
    """Emit one strictly zero-PII structured log line for a completed/failed tool call."""
    from api.middlewares.observability import get_request_id

    timing = _CURRENT_TURN.get()
    if timing is not None:
        timing.record_tool_step(_sanitize_tool_name(tool), max(0, int(latency_ms)))
    run = _sanitize_correlation_id(timing.run if timing is not None else None)
    request_id = _sanitize_correlation_id(get_request_id())
    # Pre-format into record.msg (with empty record.args) after strict field-level
    # sanitization so SensitiveLogFilter's standalone UID heuristic does not redact
    # 24+-char snake_case tool names (e.g. send_a2ui_json_to_client) or error codes
    # while still running substring redaction over the emitted message.
    line = (
        f"one_agent_chat_tool_outcome run={run} tool={_sanitize_tool_name(tool)} "
        f"outcome={outcome} latency_ms={max(0, int(latency_ms))} "
        f"error_class={error_class} error_code={error_code} request_id={request_id}"
    )
    logger.info(line)


def _prune_bounded_timestamps(table: dict[tuple[str, str], float], now: float) -> None:
    if len(table) < _TOOL_TELEMETRY_MAX_PENDING:
        return
    cutoff = now - _TOOL_TELEMETRY_STALE_SECONDS
    stale = [key for key, ts in table.items() if ts < cutoff]
    for key in stale:
        table.pop(key, None)
    while len(table) >= _TOOL_TELEMETRY_MAX_PENDING:
        table.pop(next(iter(table)), None)


def _tool_call_key(tool_context: Any) -> tuple[str, str]:
    invocation_id = str(getattr(tool_context, "invocation_id", "") or "")
    call_id = getattr(tool_context, "function_call_id", None)
    call_key = str(call_id) if call_id else f"ctx:{id(tool_context)}"
    return invocation_id, call_key


class ToolOutcomeTelemetryPlugin(BasePlugin):
    """Zero-PII ADK plugin emitting one structured outcome line per tool call.

    Observes every tool invocation on the root agent and sub-agents without ever
    altering tool arguments, results, or error handling (all callbacks return
    ``None``). Never logs arguments, prompts, filenames, tokens, or payloads.
    """

    def __init__(self) -> None:
        super().__init__(name="hussh_tool_outcome_telemetry_plugin")
        self._pending: dict[tuple[str, str], float] = {}
        self._error_logged: dict[tuple[str, str], float] = {}

    async def before_tool_callback(
        self,
        *,
        tool: Any,
        tool_args: dict[str, Any],
        tool_context: Any,
    ) -> dict[str, Any] | None:
        del tool, tool_args
        try:
            now = time.perf_counter()
            key = _tool_call_key(tool_context)
            self._error_logged.pop(key, None)
            _prune_bounded_timestamps(self._pending, now)
            self._pending[key] = now
        except Exception:  # noqa: BLE001 - telemetry must never affect tool execution
            pass
        return None

    async def after_tool_callback(
        self,
        *,
        tool: Any,
        tool_args: dict[str, Any],
        tool_context: Any,
        result: Any,
    ) -> dict[str, Any] | None:
        del tool_args
        try:
            key = _tool_call_key(tool_context)
            if self._error_logged.pop(key, None) is not None:
                return None
            started_at = self._pending.pop(key, None)
            latency_ms = (
                0
                if started_at is None
                else max(0, round((time.perf_counter() - started_at) * 1000))
            )
            outcome, error_class, error_code = _classify_tool_result(result)
            _log_tool_outcome(
                tool=tool,
                outcome=outcome,
                latency_ms=latency_ms,
                error_class=error_class,
                error_code=error_code,
            )
        except Exception:  # noqa: BLE001 - telemetry must never affect tool execution
            pass
        return None

    async def on_tool_error_callback(
        self,
        *,
        tool: Any,
        tool_args: dict[str, Any],
        tool_context: Any,
        error: BaseException,
    ) -> dict[str, Any] | None:
        del tool_args
        try:
            now = time.perf_counter()
            key = _tool_call_key(tool_context)
            started_at = self._pending.pop(key, None)
            _prune_bounded_timestamps(self._error_logged, now)
            self._error_logged[key] = now
            latency_ms = 0 if started_at is None else max(0, round((now - started_at) * 1000))
            outcome, error_class, error_code = _classify_tool_error(error)
            _log_tool_outcome(
                tool=tool,
                outcome=outcome,
                latency_ms=latency_ms,
                error_class=error_class,
                error_code=error_code,
            )
        except Exception:  # noqa: BLE001 - telemetry must never affect tool execution
            pass
        return None

    async def after_run_callback(self, *, invocation_context: Any) -> None:
        try:
            invocation_id = str(getattr(invocation_context, "invocation_id", "") or "")
            if not invocation_id:
                return
            for table in (self._pending, self._error_logged):
                stale = [key for key in table if key[0] == invocation_id]
                for key in stale:
                    table.pop(key, None)
        except Exception:  # noqa: BLE001 - telemetry cleanup must never fail runs
            pass
        return None
