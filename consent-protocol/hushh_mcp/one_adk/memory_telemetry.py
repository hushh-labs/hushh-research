# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Content-free Pod memory counters. No request arguments, IDs or exception text."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from contextlib import suppress
from functools import wraps
from typing import Literal, ParamSpec, TypeVar, get_args

from hushh_mcp.runtime_providers.gemini_config import SUPPORTED_GEMINI_TEXT_MODELS

logger = logging.getLogger(__name__)
P = ParamSpec("P")
T = TypeVar("T")
Operation = Literal["memory_autowriter", "wiki_recall", "core_files_sync", "chat_stm"]
Review = Literal["memory_review", "scheduled_memory_review"]

_OUTCOMES = (
    "prepared",
    "error",
    "accepted",
    "stale",
    "ok",
    "absent",
    "unavailable",
    "applied",
    "nothing_to_save",
    "nothing_to_review",
    "refused_authority",
    "timeout",
    "failed",
    "disabled",
    "saved",
    "pending",
    "withdrawn",
    "blocked",
    "cancelled",
    "unchanged",
    "cleared",
    "refused",
)

_WIKI_PROJECTION_OUTCOMES = frozenset(
    {"saved", "pending", "withdrawn", "disabled", "unchanged", "failed", "error"}
)
_WIKI_PROJECTION_ERROR_CODES = frozenset(
    {
        "none",
        "WIKI_PKM_INVALID_DOCUMENT",
        "WIKI_PKM_INVENTORY_INCOMPLETE",
        "WIKI_PKM_RETRACTION_INCOMPLETE",
        "WIKI_PKM_LOAD_FAILED",
        "WIKI_PKM_SYNC_FAILED",
        "WIKI_BATCH_INCOMPLETE",
        "WIKI_NOT_FOUND",
        "WIKI_CONFLICT",
        "WIKI_SCHEMA_INVALID",
        "WIKI_SECRET_REFUSED",
        "WIKI_AUTHORITY_CHANGED",
        "WIKI_UNKNOWN_ERROR",
    }
)
_CONNECTOR_MEMORY_SOURCES = frozenset(
    {"gmail", "calendar", "drive", "contacts", "plaid", "stripe", "location", "mcp"}
)
_CONNECTOR_MEMORY_OUTCOMES = frozenset(
    {"saved", "unchanged", "pending", "refused", "unavailable", "failed"}
)
_GOAL_TASK_OUTCOMES = frozenset({"saved", "unchanged", "cleared", "conflict", "failed"})


def safe_provider(provider: str) -> str:
    normalized = (provider or "").strip().lower()
    if not normalized:
        return "unknown"
    if normalized == "azure-openai":
        normalized = "azure_openai"
    return (
        normalized
        if normalized in ("gemini", "vertex", "openai", "azure_openai", "anthropic", "puppy")
        else "other"
    )


def safe_model(model: str, provider: str = "") -> str:
    """Map runtime model identifiers to closed canonical labels without leaking custom names."""
    raw = (model or "").strip().lower()
    if not raw:
        return "unknown"
    leaf = raw.rsplit("/", 1)[-1]
    for release in SUPPORTED_GEMINI_TEXT_MODELS:
        if leaf == release or leaf.startswith(f"{release}-"):
            return release
    prov = safe_provider(provider)
    if (
        leaf in ("puppy-one", "puppy")
        or leaf.startswith(("puppy-one-", "puppy-"))
        or prov == "puppy"
    ):
        return "puppy-one"
    if (
        leaf in ("azure-openai", "azure_openai")
        or leaf.startswith(("azure-openai-", "azure_openai_"))
        or prov == "azure_openai"
    ):
        return "azure-openai"
    return "other"


def classify_wiki_projection_error(error_or_code: object) -> str:
    """Bucket a Wiki/PKM projection failure into a closed error code without message leakage."""
    if error_or_code is None or error_or_code == "":
        return "none"
    raw = (
        error_or_code
        if isinstance(error_or_code, str)
        else getattr(error_or_code, "code", None) or str(error_or_code)
    )
    candidate = str(raw or "").strip()
    if not candidate or candidate == "none":
        return "none"
    if candidate in _WIKI_PROJECTION_ERROR_CODES:
        return candidate
    if candidate.startswith("WIKI_PKM_"):
        return "WIKI_PKM_SYNC_FAILED"
    return "WIKI_UNKNOWN_ERROR"


def record_memory_event(
    event: Review | Operation,
    outcome: str,
    ops_count: int,
    elapsed_ms: int,
    *,
    model: str = "",
    provider: str = "",
) -> None:
    if event not in (*get_args(Review), *get_args(Operation)):
        return
    model_label = safe_model(model, provider)
    # A failing log adapter must never turn a committed write into a retry.
    with suppress(Exception):
        logger.info(
            "one.%s model=%s provider=%s outcome=%s ops_count=%d elapsed_ms=%d",
            event,
            model_label,
            safe_provider(provider),
            outcome if outcome in _OUTCOMES else "unknown",
            max(0, int(ops_count)),
            max(0, int(elapsed_ms)),
        )


def record_wiki_projection_event(
    *,
    outcome: str,
    materialized_count: int = 0,
    candidate_count: int = 0,
    conflicted_count: int = 0,
    retracted_count: int = 0,
    error_code: object = "none",
    elapsed_ms: int = 0,
) -> None:
    """Emit content-free Personal Wiki / PKM projection counts and closed error buckets."""
    safe_outcome = outcome if outcome in _WIKI_PROJECTION_OUTCOMES else "unknown"
    with suppress(Exception):
        logger.info(
            "one.wiki_projection outcome=%s materialized=%d candidate=%d conflicted=%d retracted=%d error_code=%s elapsed_ms=%d",
            safe_outcome,
            max(0, int(materialized_count)),
            max(0, int(candidate_count)),
            max(0, int(conflicted_count)),
            max(0, int(retracted_count)),
            classify_wiki_projection_error(error_code),
            max(0, int(elapsed_ms)),
        )


def record_connector_memory_saved(
    *,
    connector: str,
    outcome: str,
    ops_count: int = 0,
    elapsed_ms: int = 0,
) -> None:
    """Emit content-free connector memory commit counters with closed connector and outcome labels."""
    normalized_connector = (connector or "").strip().lower()
    if not normalized_connector:
        safe_connector = "unknown"
    elif normalized_connector in _CONNECTOR_MEMORY_SOURCES:
        safe_connector = normalized_connector
    else:
        safe_connector = "other"
    safe_outcome = outcome if outcome in _CONNECTOR_MEMORY_OUTCOMES else "unknown"
    with suppress(Exception):
        logger.info(
            "one.connector_memory_saved connector=%s outcome=%s ops_count=%d elapsed_ms=%d",
            safe_connector,
            safe_outcome,
            max(0, int(ops_count)),
            max(0, int(elapsed_ms)),
        )


def record_goal_task_progressed(
    *,
    outcome: str,
    completed_tasks: int = 0,
    progressed_goals: int = 0,
    elapsed_ms: int = 0,
) -> None:
    """Emit content-free goal/task progression commit counters without titles or identifiers."""
    safe_outcome = outcome if outcome in _GOAL_TASK_OUTCOMES else "unknown"
    with suppress(Exception):
        logger.info(
            "one.goal_task_progressed outcome=%s completed_tasks=%d progressed_goals=%d elapsed_ms=%d",
            safe_outcome,
            max(0, int(completed_tasks)),
            max(0, int(progressed_goals)),
            max(0, int(elapsed_ms)),
        )


def measure_memory_operation(
    event: Operation,
) -> Callable[[Callable[P, Awaitable[T]]], Callable[P, Awaitable[T]]]:
    """Count one accepted mirror request, successful fold or lookup hit per invocation."""

    def decorate(fn: Callable[P, Awaitable[T]]) -> Callable[P, Awaitable[T]]:
        @wraps(fn)
        async def measured(*args: P.args, **kwargs: P.kwargs) -> T:
            start = time.perf_counter()
            outcome = "failed"
            try:
                result = await fn(*args, **kwargs)
                if event == "memory_autowriter":
                    outcome = "accepted" if result else "stale"
                elif event == "wiki_recall" and isinstance(result, dict):
                    outcome = result.get("status", "unknown")
                else:
                    outcome = "ok"
                return result
            finally:
                elapsed = round((time.perf_counter() - start) * 1000)
                record_memory_event(event, outcome, int(outcome in ("accepted", "ok")), elapsed)

        return measured

    return decorate


def record_email_acknowledgment(outcome: str, elapsed_ms: int) -> None:
    """One ledger check attempt. The browser owns the count of saved facts."""
    allowed = ("verified", "unchanged", "pending", "unavailable", "failed", "refused")
    with suppress(Exception):
        logger.info(
            "one.email_memory_ack outcome=%s elapsed_ms=%d",
            outcome if type(outcome) is str and outcome in allowed else "unknown",
            max(0, int(elapsed_ms)),
        )


_SCHEDULE_EVENTS = frozenset(
    {
        "triggered",
        "approval_resumed",
        "approval_refused",
        "delivery_retry",
        "delivery_failed",
        "model_retry",
        "terminal_correction",
        "completed",
        "failed",
        "needs_review",
        "cancelled",
        "outcome_uncertain",
        "settlement_failed",
        "cleanup_failed",
        "paused",
        "missed",
    }
)


def record_schedule_event(event: str, *, goal_linked: bool = False) -> None:
    """Never include schedule, occurrence, goal, approval or delivery identifiers."""
    with suppress(Exception):
        logger.info(
            "one.schedule_lifecycle event=%s goal_linked=%s",
            event if type(event) is str and event in _SCHEDULE_EVENTS else "unknown",
            "true" if goal_linked is True else "false",
        )


Grounding = Literal["file_search", "file_read", "workspace_read", "core_files_refresh"]
_CORE_NAMES = frozenset({"soul.md", "identity.md", "memory.md", "style.md"})
_READ_STATUS = {
    "not_found": "miss",
    "empty": "miss",
    "blocked": "blocked",
    "permission_required": "blocked",
    "invalid_argument": "invalid",
    "ambiguous": "ambiguous",
    "unavailable": "unavailable",
    "api_available": "redirected",
    "not_accessible": "not_accessible",
}


def _grounding_outcome(operation: Grounding, result: object) -> tuple[str, str]:
    """Measure returned evidence, never interpreting connector prose as a match."""
    if not isinstance(result, dict):
        return "unknown", "unknown"
    status = result.get("status")
    outcome = _READ_STATUS.get(status, "unknown") if type(status) is str else "unknown"
    if operation == "core_files_refresh":
        name = result.get("file_name")
        source = name if type(name) is str and name in _CORE_NAMES else "unknown"
        if status == "ok":
            outcome = "template" if result.get("source") == "default_template" else "ok"
        return source, outcome
    if operation == "workspace_read":
        provider = result.get("provider")
        source = (
            provider
            if type(provider) is str and provider in ("gmail", "drive", "calendar")
            else "unknown"
        )
        if status != "ok":
            return source, outcome
        payload = result.get("result")
        if not isinstance(payload, dict):
            return source, "unknown"
        workspace_op = result.get("operation")
        keys = (
            {
                ("drive", "search_files"): ("files",),
                ("drive", "list_recent_files"): ("files",),
                ("gmail", "search_threads"): ("threads",),
                ("calendar", "list_events"): ("events", "items"),
            }.get((source, workspace_op))
            if type(workspace_op) is str
            else None
        )
        if not keys:
            return source, "ok"
        for key in keys:
            items = payload.get(key)
            if isinstance(items, list):
                if items:
                    return source, "hit"
                if (
                    result.get("truncated")
                    or payload.get("more_available")
                    or payload.get("nextPageToken")
                ):
                    return source, "partial"
                return source, "miss"
        return source, "unknown"
    if status != "ok":
        return "one_files", outcome
    if operation == "file_read":
        if result.get("extracted") is False:
            return "one_files", "metadata_only"
        return "one_files", "hit" if result.get("untrusted_content") else "miss"
    matches = result.get("matches")
    if not isinstance(matches, list):
        return "one_files", "unknown"
    # Only the final bounded page counts. A Drive-only match is not a private Files hit.
    if not matches:
        return "one_files", "miss"
    sources = {item.get("source") for item in matches if isinstance(item, dict)}
    if sources == {"one_files", "google_drive"}:
        return "combined", "hit"
    if sources == {"google_drive"}:
        return "drive", "hit"
    return "one_files", "hit" if sources == {"one_files"} else "unknown"


def measure_grounding(
    operation: Grounding,
) -> Callable[[Callable[P, Awaitable[T]]], Callable[P, Awaitable[T]]]:
    """Keep telemetry outside ADK declarations, returned payloads, and tool failure semantics."""

    def decorate(fn: Callable[P, Awaitable[T]]) -> Callable[P, Awaitable[T]]:
        @wraps(fn)
        async def measured(*args: P.args, **kwargs: P.kwargs) -> T:
            start = time.perf_counter()
            source, outcome = "unknown", "failed"
            try:
                result = await fn(*args, **kwargs)
                source, outcome = "unknown", "unknown"
                with suppress(Exception):
                    source, outcome = _grounding_outcome(operation, result)
                return result
            except asyncio.CancelledError:
                outcome = "cancelled"
                raise
            finally:
                with suppress(Exception):
                    logger.info(
                        "one.grounding operation=%s source=%s outcome=%s elapsed_ms=%d",
                        operation
                        if type(operation) is str and operation in get_args(Grounding)
                        else "unknown",
                        source,
                        outcome,
                        max(0, round((time.perf_counter() - start) * 1000)),
                    )

        return measured

    return decorate
