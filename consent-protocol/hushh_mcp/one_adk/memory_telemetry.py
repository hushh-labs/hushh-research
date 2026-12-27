# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Content-free Pod memory counters. No request arguments, IDs or exception text."""

from __future__ import annotations

import logging
import time
from collections.abc import Awaitable, Callable
from contextlib import suppress
from functools import wraps
from typing import Literal, ParamSpec, TypeVar, get_args

logger = logging.getLogger(__name__)
P = ParamSpec("P")
T = TypeVar("T")
Operation = Literal["memory_autowriter", "wiki_recall", "core_files_sync"]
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
)


def safe_provider(provider: str) -> str:
    if not provider:
        return "unknown"
    return (
        provider
        if provider in ("gemini", "vertex", "openai", "azure_openai", "anthropic", "puppy")
        else "other"
    )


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
    model_label = "gemini-helium" if model == "gemini-helium" else "other" if model else "unknown"
    # A failing log adapter must never turn a committed write into a retry.
    with suppress(Exception):
        logger.info(
            "one.%s model=%s provider=%s outcome=%s ops_count=%d elapsed_ms=%d",
            event,
            model_label,
            safe_provider(provider),
            outcome if outcome in _OUTCOMES else "unknown",
            ops_count,
            elapsed_ms,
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
