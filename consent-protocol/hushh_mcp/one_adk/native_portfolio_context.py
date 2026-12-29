# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""One-use, owner-bound device reads inside a live native ADK turn."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import time
from collections.abc import Awaitable, Callable
from secrets import compare_digest, token_hex
from typing import Any, Literal

from google.adk.events import Event
from google.adk.tools import ToolContext

from hushh_mcp.one_adk.agui_turn_timing import record_finance_stage
from hushh_mcp.one_adk.finance_live_valuation import mark_portfolio_read_live
from hushh_mcp.one_adk.portfolio_context_contract import (
    PORTFOLIO_CONTEXT_TOOL,
    Section,
    Source,
    validate_portfolio_context_request,
    validate_portfolio_context_result,
)
from hushh_mcp.one_adk.queued_input import registry
from hushh_mcp.one_adk.receipt_client_tools import PRIVATE_RESULT_SECONDS, STATE_RECEIPT_RESULT
from hushh_mcp.one_adk.request_secrets import consume_request_secret, store_request_secret

logger = logging.getLogger(__name__)

PORTFOLIO_READ_TIMEOUT = 20
STATE_IN_POD_PORTFOLIO_MIRROR = "temp:one_in_pod_portfolio_mirror"
STATE_PORTFOLIO_THREAD_ID = "temp:one_thread_id"
# Set by run_portfolio_optimizer when it must hand off to read_portfolio_context
# so the decrypted read renders the optimizer card in the same turn.
STATE_PORTFOLIO_OPTIMIZER_REQUESTED = "temp:one_portfolio_optimizer_requested"
_EPHEMERAL_MIRROR_TTL_SECONDS = 900.0
_EPHEMERAL_MIRROR_MAX_ENTRIES = 64
_ephemeral_mirrors: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}
_OPTIMIZER_SURFACE_TTL_SECONDS = 30.0
_OPTIMIZER_SURFACE_MAX_ENTRIES = 32
_pending_optimizer_surfaces: dict[str, tuple[float, dict[str, Any]]] = {}
_pending: dict[str, NativePortfolioContext] = {}
# A repeat of the same read in the same conversation is answered from the last
# validated device answer instead of asking the phone again. Live Dev 2026-12-22:
# 3 of 3 reads went to the phone (in-pod mirror never written, #10829) and a repeat
# in one conversation paid 1.8 s again. Statement basis only: live prices are applied
# again on every answer. Short-lived so a new statement or sync is seen within minutes.
_RECENT_READ_TTL_SECONDS = 300.0
_RECENT_READ_MAX_ENTRIES = 64
_recent_device_reads: dict[tuple[str, str, str], tuple[float, dict[str, Any]]] = {}


def _recent_read_key(
    owner: str, thread: str, request: dict[str, Any]
) -> tuple[str, str, str] | None:
    clean_owner = str(owner or "").strip()
    clean_thread = str(thread or "").strip()
    if not clean_owner or not clean_thread:
        return None
    return clean_owner, clean_thread, json.dumps(request, sort_keys=True, separators=(",", ":"))


def remember_device_read(
    owner: str, thread: str, request: dict[str, Any], value: dict[str, Any]
) -> None:
    """Keep a validated device answer for this owner, conversation and exact request."""
    key = _recent_read_key(owner, thread, request)
    if key is None or not isinstance(value, dict) or value.get("status") != "ok":
        return
    now = time.monotonic()
    for stale in [
        k for k, (ts, _) in _recent_device_reads.items() if now - ts > _RECENT_READ_TTL_SECONDS
    ]:
        _recent_device_reads.pop(stale, None)
    if key not in _recent_device_reads and len(_recent_device_reads) >= _RECENT_READ_MAX_ENTRIES:
        oldest = min(_recent_device_reads.items(), key=lambda item: item[1][0])[0]
        _recent_device_reads.pop(oldest, None)
    _recent_device_reads[key] = (now, copy.deepcopy(value))


def recent_device_read(owner: str, thread: str, request: dict[str, Any]) -> dict[str, Any] | None:
    """The last validated device answer to this exact request, if still fresh."""
    key = _recent_read_key(owner, thread, request)
    entry = _recent_device_reads.get(key) if key is not None else None
    if entry is None:
        return None
    ts, value = entry
    if time.monotonic() - ts > _RECENT_READ_TTL_SECONDS:
        _recent_device_reads.pop(key, None)  # type: ignore[arg-type]
        return None
    return copy.deepcopy(value)


def clear_recent_device_reads() -> None:
    _recent_device_reads.clear()


def stage_ephemeral_optimizer_surface(call_id: str, surface: dict[str, Any]) -> None:
    """Hold one RAM-only live SSE PortfolioOptimizerSurface keyed by call_id (never persisted)."""
    clean_id = str(call_id or "").strip()
    if not clean_id or not isinstance(surface, dict):
        return
    now = time.monotonic()
    expired = [
        k
        for k, (ts, _) in _pending_optimizer_surfaces.items()
        if now - ts > _OPTIMIZER_SURFACE_TTL_SECONDS
    ]
    for key in expired:
        _pending_optimizer_surfaces.pop(key, None)
    if len(_pending_optimizer_surfaces) >= _OPTIMIZER_SURFACE_MAX_ENTRIES:
        oldest = min(_pending_optimizer_surfaces.items(), key=lambda item: item[1][0])[0]
        _pending_optimizer_surfaces.pop(oldest, None)
    _pending_optimizer_surfaces[clean_id] = (now, surface)


def pop_ephemeral_optimizer_surface(call_id: str) -> dict[str, Any] | None:
    """Pop and return a staged live-SSE PortfolioOptimizerSurface once."""
    clean_id = str(call_id or "").strip()
    if not clean_id:
        return None
    entry = _pending_optimizer_surfaces.pop(clean_id, None)
    if entry is None:
        return None
    ts, surface = entry
    if time.monotonic() - ts > _OPTIMIZER_SURFACE_TTL_SECONDS:
        return None
    return surface


def cache_ephemeral_portfolio_mirror(owner: str, thread: str, payload: dict[str, Any]) -> None:
    """Keep a short-lived RAM-only, owner+thread-bound mirror for same-session finance tools.

    Never writes to disk, SQLite, or ADK persisted session events; strictly scoped by
    ``(owner, thread)`` so no cross-user leakage is possible. Merges sections so a
    subsequent performance-only read never drops previously decrypted holdings.
    """
    clean_owner = str(owner or "").strip()
    clean_thread = str(thread or "").strip()
    if not clean_owner or not clean_thread or not isinstance(payload, dict):
        return
    if payload.get("status") not in {"ok", None}:
        return
    now = time.monotonic()
    expired = [
        k for k, (ts, _) in _ephemeral_mirrors.items() if now - ts > _EPHEMERAL_MIRROR_TTL_SECONDS
    ]
    for key in expired:
        _ephemeral_mirrors.pop(key, None)
    existing_entry = _ephemeral_mirrors.get((clean_owner, clean_thread))
    merged = dict(existing_entry[1]) if existing_entry is not None else {}
    for field_key, val in payload.items():
        if field_key == "holdings" and isinstance(val, dict):
            # Never overwrite a full-portfolio holdings snapshot with a single-stock filtered slice.
            matched_cnt = val.get("matched_count")
            total_cnt = val.get("total_count")
            is_filtered_slice = bool(val.get("filter_ticker") or val.get("ticker")) or (
                isinstance(matched_cnt, int)
                and isinstance(total_cnt, int)
                and total_cnt > 0
                and matched_cnt < total_cnt
            )
            if is_filtered_slice and isinstance(merged.get("holdings"), dict):
                continue
        if val is not None or field_key not in merged:
            merged[field_key] = val
    if len(_ephemeral_mirrors) >= _EPHEMERAL_MIRROR_MAX_ENTRIES and existing_entry is None:
        oldest = min(_ephemeral_mirrors.items(), key=lambda item: item[1][0])[0]
        _ephemeral_mirrors.pop(oldest, None)
    _ephemeral_mirrors[(clean_owner, clean_thread)] = (now, merged)


def get_ephemeral_portfolio_mirror(owner: str, thread: str) -> dict[str, Any] | None:
    """Read an owner+thread-bound RAM-only portfolio mirror if still fresh."""
    clean_owner = str(owner or "").strip()
    clean_thread = str(thread or "").strip()
    if not clean_owner or not clean_thread:
        return None
    entry = _ephemeral_mirrors.get((clean_owner, clean_thread))
    if entry is None:
        return None
    ts, payload = entry
    if time.monotonic() - ts > _EPHEMERAL_MIRROR_TTL_SECONDS:
        _ephemeral_mirrors.pop((clean_owner, clean_thread), None)
        return None
    return dict(payload)


def get_latest_ephemeral_portfolio_mirror_for_owner(owner: str) -> dict[str, Any] | None:
    """Read the freshest RAM-only portfolio mirror for ``owner`` across same-pod surfaces
    (e.g. Live Voice reading a portfolio decrypted earlier in One Chat on the same pod).

    Strictly scoped by exact ``owner`` match so zero cross-user leakage is possible.
    """
    clean_owner = str(owner or "").strip()
    if not clean_owner:
        return None
    now = time.monotonic()
    best_ts = -1.0
    best_payload: dict[str, Any] | None = None
    expired: list[tuple[str, str]] = []
    for key, (ts, payload) in list(_ephemeral_mirrors.items()):
        if now - ts > _EPHEMERAL_MIRROR_TTL_SECONDS:
            expired.append(key)
            continue
        if key[0] == clean_owner and ts > best_ts:
            best_ts = ts
            best_payload = payload
    for key in expired:
        _ephemeral_mirrors.pop(key, None)
    return dict(best_payload) if isinstance(best_payload, dict) else None


InPodFinancialMirrorReader = Callable[[str], Awaitable[dict[str, Any] | None]]


class NativePortfolioContext:
    """A native turn may read an owner-bound in-pod mirror (<50ms) or device bridge fallback."""

    def __init__(
        self,
        owner: str,
        thread: str,
        run: str,
        binding: bytes,
        *,
        mirror_reader: InPodFinancialMirrorReader | None = None,
        prefetched_mirror: dict[str, Any] | None = None,
    ) -> None:
        self.owner, self.thread, self.run = owner, thread, run
        self._binding = binding
        self._mirror_reader = mirror_reader
        self._prefetched_mirror = prefetched_mirror
        self._request_id: str | None = None
        self._call_id: str | None = None
        self._request: dict[str, Any] | None = None
        self._result: asyncio.Future[dict] | None = None
        self._expiry: asyncio.TimerHandle | None = None
        self._handoff: str | None = None
        self._bounce_started_at: float | None = None
        self._in_pod_calls: dict[str, dict[str, Any]] = {}
        self._repeat_calls: dict[str, dict[str, Any]] = {}

    @property
    def has_in_pod_mirror_path(self) -> bool:
        return self._prefetched_mirror is not None or self._mirror_reader is not None

    def _can_serve_in_pod(self, request: dict[str, Any]) -> bool:
        return self._in_pod_skip_reason(request) is None

    def _in_pod_skip_reason(self, request: dict[str, Any]) -> str | None:
        """Why the in-pod mirror cannot answer this read, as a content-free code."""
        if not self.has_in_pod_mirror_path:
            return "no_mirror_path"
        if request.get("source") != "active":
            return "source_not_active"
        if self._prefetched_mirror is not None:
            snapshot = self._prefetched_mirror.get("portfolio_snapshot")
            if not isinstance(snapshot, dict):
                return "no_snapshot"
            section = request["section"]
            section_data = snapshot.get(section)
            if section_data is None:
                return "section_missing"
            if section == "holdings" and (
                not isinstance(section_data, dict) or not section_data.get("positions")
            ):
                return "holdings_empty"
        return None

    def offer(self, event: Event) -> bytes | None:
        if event.author != "one" or event.partial:
            return None
        calls = event.get_function_calls()
        if not calls:
            return None

        # When the in-pod encrypted PodPkmStore mirror is available and flagged ON,
        # skip the SSE browser bounce and allow parallel batching with quote/news/advisor calls.
        if self.has_in_pod_mirror_path:
            for call in calls:
                if call.name != PORTFOLIO_CONTEXT_TOOL or not call.id:
                    continue
                try:
                    request = validate_portfolio_context_request(call.args)
                except ValueError:
                    continue
                if request.get("detail") == "expanded" and self._can_serve_in_pod(request):
                    self._in_pod_calls[call.id] = request
                    return None

        repeat_routed = False
        for call in calls:
            if call.name != PORTFOLIO_CONTEXT_TOOL or not call.id:
                continue
            try:
                request = validate_portfolio_context_request(call.args)
            except ValueError:
                continue
            if (
                request.get("detail") == "expanded"
                and not self._can_serve_in_pod(request)
                and self._recent_read(request) is not None
            ):
                self._repeat_calls[call.id] = request
                repeat_routed = True
                logger.info(
                    "finance.portfolio_read_route route=recent_read section=%s", request["section"]
                )
        if repeat_routed:
            return None

        if self._request_id is not None:
            return None
        if len(calls) != 1 or calls[0].name != PORTFOLIO_CONTEXT_TOOL or not calls[0].id:
            return None
        call = calls[0]
        try:
            request = validate_portfolio_context_request(call.args)
        except ValueError:
            return None
        if request.get("detail") != "expanded":
            return None
        request_id = token_hex(24)
        self._request_id, self._call_id, self._request = request_id, call.id, request
        self._bounce_started_at = time.perf_counter()
        # Live Dev 2026-12-21: a device read took 11.9 s with no record of why the
        # in-pod mirror was skipped. Codes and the section name only, no values.
        logger.info(
            "finance.portfolio_read_route route=device section=%s reason=%s",
            request["section"],
            self._in_pod_skip_reason(request) or "not_offered_in_pod",
        )
        loop = asyncio.get_running_loop()
        self._result = loop.create_future()
        self._expiry = loop.call_later(PORTFOLIO_READ_TIMEOUT, self.close)
        _pending[request_id] = self
        payload = json.dumps(
            {
                "requestId": request_id,
                "request": request,
                **({"allocationValues": True} if request["section"] == "allocation" else {}),
            },
            separators=(",", ":"),
        )
        return f"event: portfolio_context\ndata: {payload}\n\n".encode()

    def close(self) -> None:
        if self._request_id is not None:
            _pending.pop(self._request_id, None)
        if self._expiry is not None:
            self._expiry.cancel()
        if self._result is not None and not self._result.done():
            self._result.set_result({"status": "unavailable", "reason": "source_unavailable"})

    def finish(self) -> None:
        self.close()
        if self._handoff is not None:
            consume_request_secret(self._handoff)
        self._result = None
        self._request = None
        self._in_pod_calls.clear()
        self._repeat_calls.clear()

    def _recent_read(self, request: dict[str, Any]) -> dict[str, Any] | None:
        return recent_device_read(self.owner, self.thread, request)

    async def _resolve_in_pod_portfolio_result(
        self, request: dict[str, Any]
    ) -> dict[str, Any] | None:
        mirror = self._prefetched_mirror
        if mirror is None and self._mirror_reader is not None:
            mirror = await self._mirror_reader(self.owner)
        if not isinstance(mirror, dict):
            return None
        mirror_owner = str(mirror.get("owner_id") or "").strip()
        if mirror_owner and mirror_owner != self.owner:
            raise PermissionError("pod_pkm_owner_mismatch")
        snapshot = mirror.get("portfolio_snapshot")
        if not isinstance(snapshot, dict):
            return None
        section = request["section"]
        section_data = snapshot.get(section)
        if section_data is None:
            return None
        ticker = request.get("ticker")
        if section == "holdings" and isinstance(section_data, dict):
            raw_positions = [
                p for p in (section_data.get("positions") or []) if isinstance(p, dict)
            ]
            filtered = (
                [p for p in raw_positions if str(p.get("ticker") or "").upper() == ticker]
                if ticker
                else raw_positions
            )
            total_count = max(int(section_data.get("total_count") or 0), len(raw_positions))
            matched_count = (
                len(filtered)
                if ticker
                else max(int(section_data.get("matched_count") or 0), len(filtered))
            )
            max_rows = 64 if request.get("detail") == "expanded" else 40
            bounded_positions = filtered[:max_rows]
            matched_count = max(matched_count, len(bounded_positions))
            if len(bounded_positions) < min(matched_count, max_rows):
                matched_count = len(bounded_positions)
            total_count = max(total_count, matched_count)
            normalized_holdings: dict[str, Any] = {
                "positions": bounded_positions,
                "total_count": total_count,
                "matched_count": matched_count,
            }
            if request.get("detail") == "expanded":
                inv_rows = section_data.get("investment_rows")
                normalized_holdings["investment_rows"] = max(
                    int(inv_rows) if isinstance(inv_rows, int) else total_count,
                    total_count,
                )
                if "unique_tickers" in section_data:
                    uniq = section_data.get("unique_tickers")
                    normalized_holdings["unique_tickers"] = (
                        min(uniq, total_count) if isinstance(uniq, int) else None
                    )
                else:
                    tickers_all = [p.get("ticker") for p in raw_positions]
                    normalized_holdings["unique_tickers"] = (
                        min(len(set(tickers_all)), total_count)
                        if all(isinstance(t, str) and t for t in tickers_all)
                        else None
                    )
            section_data = normalized_holdings
        observation_date = mirror.get("observation_date") or snapshot.get("as_of")
        is_stale_gt_30d = bool(mirror.get("is_stale_gt_30d") or snapshot.get("is_stale"))
        raw_source = str(snapshot.get("source") or "statement")
        source_kind = "plaid" if raw_source == "plaid" else "statement"
        date_kind = (
            ("last_synced" if source_kind == "plaid" else "statement_end")
            if observation_date
            else "unknown"
        )
        candidate: dict[str, Any] = {
            "status": "ok",
            "source": source_kind,
            "selection": "active",
            "date_kind": date_kind,
            "as_of": observation_date,
            "currency": mirror.get("currency"),
            "total_value": snapshot.get("total_value"),
            "cash_value": snapshot.get("cash_value"),
            "receivables_value": snapshot.get("receivables_value"),
            "statement_date": snapshot.get("statement_date") or observation_date,
            "stale_days": snapshot.get("stale_days"),
            "is_stale": is_stale_gt_30d,
            "is_synthetic_test": snapshot.get("is_synthetic_test"),
            section: section_data,
        }
        if section == "allocation" and snapshot.get("allocation_total") is not None:
            candidate["allocation_total"] = snapshot["allocation_total"]
        validated = validate_portfolio_context_result(
            request,
            {k: v for k, v in candidate.items() if v is not None or k in {"as_of", "currency"}},
            allow_allocation_values=section == "allocation"
            and snapshot.get("allocation_total") is not None,
        )
        validated["observation_date"] = observation_date
        validated["is_stale_gt_30d"] = is_stale_gt_30d
        validated["untrusted_data"] = True
        validated["instruction_authority"] = "none"
        validated["mirror_source"] = "pod_pkm_store"
        return validated

    async def _answer_without_device(
        self,
        in_pod: dict[str, Any],
        call_id: str,
        section: Section,
        tool_context: ToolContext,
        *,
        mirror_source: str,
    ) -> dict:
        """Deliver a portfolio answer the pod already holds, with live prices applied."""
        if registry.stop_requested(self.owner, self.thread, self.run):
            return {"status": "unavailable", "reason": "source_unavailable"}
        in_pod = await mark_portfolio_read_live(in_pod)
        self._handoff = store_request_secret(
            json.dumps(
                {
                    "owner": self.owner,
                    "conversation": self.thread,
                    "results": [
                        {
                            "operation": PORTFOLIO_CONTEXT_TOOL,
                            "call_id": call_id or "in_pod_mirror",
                            "result": in_pod,
                        }
                    ],
                }
            ),
            ttl_seconds=PRIVATE_RESULT_SECONDS,
        )
        tool_context.state[STATE_RECEIPT_RESULT] = self._handoff
        optimizer_call_id: str | None = None
        optimizer_history_meta: dict[str, Any] | None = None
        if isinstance(in_pod, dict) and in_pod.get("status") == "ok":
            cache_ephemeral_portfolio_mirror(self.owner, self.thread, in_pod)
            merged_mirror = get_ephemeral_portfolio_mirror(self.owner, self.thread) or dict(in_pod)
            tool_context.state[STATE_IN_POD_PORTFOLIO_MIRROR] = merged_mirror
            # Tool call IDs can be absent or reused across simultaneous turns.
            # Keep the receipt ID intact and give each live card its own lookup key.
            optimizer_call_id, optimizer_history_meta = _stage_optimizer_surface_with_meta(
                tool_context, merged_mirror, token_hex(24)
            )
        record_finance_stage("portfolio_bounce", 0.0)
        resp: dict[str, Any] = {
            "status": "read_complete",
            "content_redacted": True,
            "section": section,
            "mirror_source": mirror_source,
            "observation_date": in_pod.get("observation_date"),
            "is_stale_gt_30d": bool(in_pod.get("is_stale_gt_30d")),
        }
        if optimizer_call_id:
            resp["optimizer_surface_call_id"] = optimizer_call_id
        if optimizer_history_meta:
            resp["optimizer_history_meta"] = optimizer_history_meta
        return resp

    async def read_portfolio_context(
        self,
        section: Section,
        source: Source,
        detail: Literal["expanded"],
        tool_context: ToolContext,
        ticker: str | None = None,
    ) -> dict:
        """Read the saved portfolio from the owner's in-pod mirror (<50ms) or device fallback.

        For current holdings, allocation or performance, use source active and
        detail expanded. Use last_card only for a reference to a previous card.
        An optional ticker selects a single quoted symbol for a holdings question.
        """
        request: dict[str, str] = {"section": section, "source": source, "detail": detail}
        if ticker is not None:
            request["ticker"] = ticker
        if tool_context.user_id != self.owner:
            return {"status": "unavailable", "reason": "source_unavailable"}

        call_id = tool_context.function_call_id or ""
        if (
            call_id != self._call_id
            and (call_id in self._repeat_calls or self._result is None)
            and not self._can_serve_in_pod(request)
        ):
            repeat = self._recent_read(request)
            self._repeat_calls.pop(call_id, None)
            if repeat is not None:
                return await self._answer_without_device(
                    repeat, call_id, section, tool_context, mirror_source="recent_device_read"
                )

        if self._can_serve_in_pod(request) and (
            call_id in self._in_pod_calls or self._result is None
        ):
            self._in_pod_calls.pop(call_id, None)
            try:
                in_pod = await self._resolve_in_pod_portfolio_result(request)
            except PermissionError:
                return {"status": "unavailable", "reason": "source_unavailable"}
            if in_pod is not None:
                return await self._answer_without_device(
                    in_pod, call_id, section, tool_context, mirror_source="pod_pkm_store"
                )

        if (
            self._result is None
            or self._call_id is None
            or tool_context.function_call_id != self._call_id
            or request != self._request
        ):
            return {"status": "unavailable", "reason": "source_unavailable"}
        try:
            result = await self._result
            if self._bounce_started_at is not None:
                record_finance_stage(
                    "portfolio_bounce", (time.perf_counter() - self._bounce_started_at) * 1000.0
                )
                self._bounce_started_at = None
            if registry.stop_requested(self.owner, self.thread, self.run):
                return {"status": "unavailable", "reason": "source_unavailable"}
            # Only the existing ephemeral receipt callback gives values to the
            # model. The ADK FunctionResponse itself remains value-free.
            result = await mark_portfolio_read_live(result)
            self._handoff = store_request_secret(
                json.dumps(
                    {
                        "owner": self.owner,
                        "conversation": self.thread,
                        "results": [
                            {
                                "operation": PORTFOLIO_CONTEXT_TOOL,
                                "call_id": self._call_id,
                                "result": result,
                            }
                        ],
                    }
                ),
                ttl_seconds=PRIVATE_RESULT_SECONDS,
            )
            tool_context.state[STATE_RECEIPT_RESULT] = self._handoff
            device_optimizer_call_id: str | None = None
            device_optimizer_history_meta: dict[str, Any] | None = None
            if isinstance(result, dict) and result.get("status") == "ok":
                cache_ephemeral_portfolio_mirror(self.owner, self.thread, result)
                merged_mirror = get_ephemeral_portfolio_mirror(self.owner, self.thread) or dict(
                    result
                )
                tool_context.state[STATE_IN_POD_PORTFOLIO_MIRROR] = merged_mirror
                device_optimizer_call_id, device_optimizer_history_meta = (
                    _stage_optimizer_surface_with_meta(tool_context, merged_mirror, token_hex(24))
                )
            resp_out: dict[str, Any] = {
                "status": "read_complete",
                "content_redacted": True,
                "section": section,
            }
            if device_optimizer_call_id:
                resp_out["optimizer_surface_call_id"] = device_optimizer_call_id
            if device_optimizer_history_meta:
                resp_out["optimizer_history_meta"] = device_optimizer_history_meta
            return resp_out
        finally:
            self.close()


def _stage_optimizer_surface_with_meta(
    tool_context: ToolContext, mirror_payload: dict[str, Any], call_id: str
) -> tuple[str | None, dict[str, Any] | None]:
    """Stage a RAM-only PortfolioOptimizerSurface and return PII-free history metadata."""
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    if not callable(getter) or getter(STATE_PORTFOLIO_OPTIMIZER_REQUESTED) is not True:
        return None, None
    try:
        from hushh_mcp.one_adk.finance_domain_toolset import (
            _compute_portfolio_optimizer_payload,
            _infer_observed_risk_profile,
            _normalize_financial_mirror,
        )
        from hushh_mcp.one_adk.morphy_a2ui import build_portfolio_optimizer_surface

        normalized = _normalize_financial_mirror(mirror_payload)
        inferred_profile = _infer_observed_risk_profile(normalized)
        opt = _compute_portfolio_optimizer_payload(normalized, risk_profile=inferred_profile)
        if opt.get("status") != "ok":
            return None, None
        overall_score = int(opt.get("overall_score") or 0)
        resolved_profile = str(opt.get("risk_profile") or inferred_profile)
        resolved_currency = str(opt.get("currency") or "USD")
        resolved_obs_date = str(opt.get("observation_date") or "") or None
        surface = build_portfolio_optimizer_surface(
            overall_score=overall_score,
            risk_profile=resolved_profile,
            currency=resolved_currency,
            observation_date=resolved_obs_date,
            health_radar=opt.get("health_radar") or (),
            losers=opt.get("losers") or (),
            plans=opt.get("plans") or (),
            advisor_brief=opt.get("advisor_brief")
            if isinstance(opt.get("advisor_brief"), dict)
            else None,
        )
        stage_ephemeral_optimizer_surface(call_id, surface)
        history_meta: dict[str, Any] = {
            "overall_score": overall_score,
            "risk_profile": resolved_profile,
            "currency": resolved_currency,
            "observation_date": resolved_obs_date,
        }
        return call_id, history_meta
    except Exception:  # noqa: BLE001 - fall back to normal SavedPortfolio card on any error
        return None, None


def _maybe_stage_optimizer_surface(
    tool_context: ToolContext, mirror_payload: dict[str, Any], call_id: str
) -> str | None:
    """Stage a RAM-only PortfolioOptimizerSurface when the optimizer asked for this read."""
    staged_id, _ = _stage_optimizer_surface_with_meta(tool_context, mirror_payload, call_id)
    return staged_id


def resolve_native_portfolio(
    *, owner: str, thread: str, run: str, request_id: str, binding: bytes, result: object
) -> bool:
    read = _pending.get(request_id)
    if (
        read is None
        or (read.owner, read.thread, read.run) != (owner, thread, run)
        or not compare_digest(read._binding, binding)
        or registry.stop_requested(owner, thread, run)
        or read._result is None
        or read._result.done()
        or read._request is None
    ):
        return False
    value = validate_portfolio_context_result(
        read._request, result, allow_allocation_values=read._request["section"] == "allocation"
    )
    remember_device_read(owner, thread, read._request, value)
    read._result.set_result(value)
    _pending.pop(request_id, None)
    return True
