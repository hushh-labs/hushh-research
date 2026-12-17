# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Owner-bound Plaid device mirror & sync bridge inside a live native ADK turn."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable
from secrets import compare_digest, token_hex
from typing import Any, Literal

from google.adk.events import Event
from google.adk.tools import ToolContext

from hushh_mcp.one_adk.agui_turn_timing import record_finance_stage
from hushh_mcp.one_adk.plaid_connector_tools import (
    PLAID_TOOL_NAMES,
    STATE_PLAID_RESULT,
    validate_plaid_tool_request,
    validate_plaid_tool_result,
)
from hushh_mcp.one_adk.queued_input import registry
from hushh_mcp.one_adk.request_secrets import consume_request_secret, store_request_secret
from hushh_mcp.runtime_settings import one_finance_chat_semantic_brain_enabled

PLAID_READ_TIMEOUT = 25
_IN_POD_PLAID_TOOLS = frozenset({"read_plaid_mirror", "read_plaid_financial_posture"})
_pending: dict[str, tuple[NativePlaidContext, str, str, dict[str, Any], asyncio.Future[dict]]] = {}
InPodPlaidMirrorReader = Callable[[str], Awaitable[dict[str, Any] | None]]


class NativePlaidContext:
    """Allow an admitted native ADK turn to read in-pod Plaid/NWS mirrors (<50ms) or device fallback."""

    def __init__(
        self,
        owner: str,
        thread: str,
        run: str,
        binding: bytes,
        *,
        mirror_reader: InPodPlaidMirrorReader | None = None,
        prefetched_mirror: dict[str, Any] | None = None,
        fast_unconnected: bool = False,
    ) -> None:
        self.owner, self.thread, self.run = owner, thread, run
        self._binding = binding
        self._mirror_reader = mirror_reader
        self._prefetched_mirror = prefetched_mirror
        self._fast_unconnected = bool(fast_unconnected)
        self._active_requests: dict[str, str] = {}
        self._futures_by_call: dict[str, tuple[str, dict[str, Any], asyncio.Future[dict]]] = {}
        self._in_pod_calls: set[str] = set()
        self._expiries: list[asyncio.TimerHandle] = []
        self._handoffs: list[str] = []

    @property
    def has_in_pod_mirror_path(self) -> bool:
        return one_finance_chat_semantic_brain_enabled() and (
            self._prefetched_mirror is not None or self._mirror_reader is not None
        )

    def offer(self, event: Event) -> bytes | None:
        if event.author != "one" or event.partial:
            return None
        frames: list[bytes] = []
        for call in event.get_function_calls():
            if not call.id:
                continue
            if self.has_in_pod_mirror_path and call.name in _IN_POD_PLAID_TOOLS:
                self._in_pod_calls.add(call.id)
                continue
            if self._fast_unconnected and call.name == "read_plaid_mirror":
                # Tool short-circuits synchronously inside before_plaid_connector_tool;
                # never emit event: plaid_context or allocate a pending future.
                continue
            if call.name not in PLAID_TOOL_NAMES or call.id in self._futures_by_call:
                continue
            if len(self._futures_by_call) >= 4:
                continue
            try:
                request = validate_plaid_tool_request(call.name, dict(call.args or {}))
            except ValueError:
                continue
            request_id = token_hex(24)
            loop = asyncio.get_running_loop()
            fut: asyncio.Future[dict] = loop.create_future()
            self._active_requests[call.id] = request_id
            self._futures_by_call[call.id] = (call.name, request, fut)
            _pending[request_id] = (self, call.id, call.name, request, fut)
            self._expiries.append(
                loop.call_later(PLAID_READ_TIMEOUT, self._expire_request, request_id)
            )
            payload = json.dumps(
                {
                    "requestId": request_id,
                    "tool": call.name,
                    "request": request,
                },
                separators=(",", ":"),
            )
            frames.append(f"event: plaid_context\ndata: {payload}\n\n".encode())
        return b"".join(frames) if frames else None

    def _expire_request(self, request_id: str) -> None:
        entry = _pending.pop(request_id, None)
        if entry is not None:
            _, _, _, _, fut = entry
            if not fut.done():
                fut.set_result({"status": "unavailable", "code": "timeout"})

    def finish(self) -> None:
        for req_id in list(self._active_requests.values()):
            self._expire_request(req_id)
        for timer in self._expiries:
            timer.cancel()
        self._expiries.clear()
        for ref in self._handoffs:
            consume_request_secret(ref)
        self._handoffs.clear()
        self._futures_by_call.clear()
        self._active_requests.clear()
        self._in_pod_calls.clear()

    async def _read_in_pod_plaid_result(
        self,
        *,
        tool_name: str,
        tool_context: ToolContext,
        include_nws: bool = True,
    ) -> dict[str, Any] | None:
        if tool_context.user_id != self.owner:
            return {"status": "unavailable", "content_redacted": True}
        mirror = self._prefetched_mirror
        if mirror is None and self._mirror_reader is not None:
            mirror = await self._mirror_reader(self.owner)
        if not isinstance(mirror, dict):
            return None
        mirror_owner = str(mirror.get("owner_id") or "").strip()
        if mirror_owner and mirror_owner != self.owner:
            return {"status": "unavailable", "content_redacted": True}
        derived_v1 = mirror.get("financial.derived_v1") or mirror.get("financial_derived_v1")
        nws_report = mirror.get("nws_report") if include_nws else None
        accounts_blob = mirror.get("financial.accounts") or mirror.get("accounts")
        cashflow_blob = mirror.get("cashflow")
        if (
            not isinstance(derived_v1, dict)
            and not isinstance(nws_report, dict)
            and not isinstance(accounts_blob, dict)
            and not isinstance(cashflow_blob, dict)
        ):
            return None
        if registry.stop_requested(self.owner, self.thread, self.run):
            return {"status": "unavailable", "content_redacted": True}

        observation_date = mirror.get("observation_date")
        is_stale_gt_30d = bool(mirror.get("is_stale_gt_30d"))
        enveloped: dict[str, Any] = {
            "status": "ok",
            "mirror_source": "pod_pkm_store",
            "observation_date": observation_date,
            "is_stale_gt_30d": is_stale_gt_30d,
            "currency": mirror.get("currency"),
            "untrusted_data": True,
            "instruction_authority": "none",
        }
        if isinstance(derived_v1, dict):
            enveloped["financial.derived_v1"] = derived_v1
        if isinstance(accounts_blob, dict):
            enveloped["financial.accounts"] = accounts_blob
        if isinstance(cashflow_blob, dict):
            enveloped["cashflow"] = cashflow_blob
        if isinstance(nws_report, dict):
            # Verbatim NWS report: never let the model recalculate scores or weights.
            enveloped["nws_report"] = nws_report

        call_id = tool_context.function_call_id or f"in_pod_{tool_name}"
        handoff = store_request_secret(
            json.dumps(
                {
                    "owner": self.owner,
                    "conversation": self.thread,
                    "results": [
                        {
                            "operation": tool_name,
                            "call_id": call_id,
                            "result": enveloped,
                        }
                    ],
                }
            ),
            ttl_seconds=60,
        )
        self._handoffs.append(handoff)
        tool_context.state[STATE_PLAID_RESULT] = handoff
        record_finance_stage("portfolio_bounce", 0.0)

        institutions = derived_v1.get("institutions") if isinstance(derived_v1, dict) else []
        accounts = derived_v1.get("accounts") if isinstance(derived_v1, dict) else []
        inst_count = (
            int(derived_v1.get("institution_count") or len(institutions or ()))
            if isinstance(derived_v1, dict)
            else 0
        )
        acct_count = (
            int(derived_v1.get("account_count") or len(accounts or ()))
            if isinstance(derived_v1, dict)
            else 0
        )
        return {
            "status": "ok",
            "connected": True,
            "institution_count": inst_count,
            "account_count": acct_count,
            "observation_date": observation_date,
            "is_stale_gt_30d": is_stale_gt_30d,
            "has_nws_report": isinstance(nws_report, dict),
            "mirror_source": "pod_pkm_store",
            "content_redacted": True,
        }

    async def _await_call(
        self, tool_name: str, expected_req: dict[str, Any], tool_context: ToolContext
    ) -> dict[str, Any]:
        call_id = tool_context.function_call_id or ""
        record = self._futures_by_call.get(call_id)
        if (
            record is None
            or tool_context.user_id != self.owner
            or record[0] != tool_name
            or record[1] != expected_req
        ):
            return {"status": "unavailable", "content_redacted": True}
        _, _, fut = record
        result = await fut
        if registry.stop_requested(self.owner, self.thread, self.run):
            return {"status": "unavailable", "content_redacted": True}
        handoff = store_request_secret(
            json.dumps(
                {
                    "owner": self.owner,
                    "conversation": self.thread,
                    "results": [
                        {
                            "operation": tool_name,
                            "call_id": call_id,
                            "result": result,
                        }
                    ],
                }
            ),
            ttl_seconds=60,
        )
        self._handoffs.append(handoff)
        tool_context.state[STATE_PLAID_RESULT] = handoff
        raw_summary = result.get("summary")
        summary: dict[str, Any] = raw_summary if isinstance(raw_summary, dict) else {}
        raw_institutions = result.get("institutions")
        summary_institutions = summary.get("institutions")
        institutions: list[Any] = (
            raw_institutions
            if isinstance(raw_institutions, list)
            else summary_institutions
            if isinstance(summary_institutions, list)
            else []
        )
        raw_accounts = result.get("accounts")
        accounts: list[Any] = raw_accounts if isinstance(raw_accounts, list) else []
        inst_count = int(
            result.get("institution_count")
            or summary.get("institution_count")
            or len(institutions)
            or 0
        )
        acct_count = int(
            result.get("account_count") or summary.get("account_count") or len(accounts) or 0
        )
        status = str(result.get("status") or "ok")
        out: dict[str, Any] = {
            "status": status,
            "connected": status not in {"not_connected", "unavailable", "connect_required"},
            "institution_count": inst_count,
            "account_count": acct_count,
            "content_redacted": True,
        }
        if status in {"not_connected", "unavailable", "connect_required"}:
            out["next_tool"] = "read_portfolio_context"
            out["note"] = (
                "Plaid bank cash data was unavailable or not connected; call "
                "read_portfolio_context(section='holdings', source='active', detail='expanded') "
                "ALONE before answering cash, liquidity, or affordability questions so you report "
                "exact saved brokerage statement cash alongside noting Plaid bank status."
            )
        return out

    async def read_plaid_mirror(
        self,
        tool_context: ToolContext,
        mirror: Literal[
            "all",
            "summary",
            "accounts",
            "liabilities",
            "portfolio",
            "cashflow",
        ] = "all",
        institution_filter: str | None = None,
    ) -> dict[str, Any]:
        """Read the owner's decrypted Plaid mirror (balances, cashflow, holdings, bills)."""
        raw: dict[str, Any] = {"mirror": mirror}
        if institution_filter is not None and str(institution_filter).strip():
            raw["institution_filter"] = str(institution_filter).strip()
        req = validate_plaid_tool_request("read_plaid_mirror", raw)
        if self.has_in_pod_mirror_path:
            in_pod = await self._read_in_pod_plaid_result(
                tool_name="read_plaid_mirror",
                tool_context=tool_context,
                include_nws=True,
            )
            if in_pod is not None:
                return in_pod
        return await self._await_call("read_plaid_mirror", req, tool_context)

    async def read_plaid_financial_posture(
        self,
        tool_context: ToolContext,
        include_nws: bool = True,
        mirror: Literal[
            "all",
            "summary",
            "accounts",
            "liabilities",
            "portfolio",
            "cashflow",
        ] = "all",
        institution_filter: str | None = None,
    ) -> dict[str, Any]:
        """Read in-pod financial.derived_v1 cash flow and verbatim nws_report (<50ms)."""
        if self.has_in_pod_mirror_path:
            in_pod = await self._read_in_pod_plaid_result(
                tool_name="read_plaid_financial_posture",
                tool_context=tool_context,
                include_nws=include_nws,
            )
            if in_pod is not None:
                return in_pod
        return await self.read_plaid_mirror(
            tool_context=tool_context,
            mirror=mirror,
            institution_filter=institution_filter,
        )

    async def sync_plaid_connector(
        self,
        tool_context: ToolContext,
        institution_filter: str | None = None,
    ) -> dict[str, Any]:
        """Trigger a fresh Plaid sync on the owner's unlocked device and return updated posture."""
        raw: dict[str, Any] = {}
        if institution_filter is not None and str(institution_filter).strip():
            raw["institution_filter"] = str(institution_filter).strip()
        req = validate_plaid_tool_request("sync_plaid_connector", raw)
        return await self._await_call("sync_plaid_connector", req, tool_context)


def resolve_native_plaid(
    *, owner: str, thread: str, run: str, request_id: str, binding: bytes, result: object
) -> bool:
    entry = _pending.get(request_id)
    if entry is None:
        return False
    ctx, _, tool_name, _, fut = entry
    if (
        (ctx.owner, ctx.thread, ctx.run) != (owner, thread, run)
        or not compare_digest(ctx._binding, binding)
        or registry.stop_requested(owner, thread, run)
        or fut.done()
    ):
        return False
    validated = validate_plaid_tool_result(tool_name, result)
    fut.set_result(validated)
    _pending.pop(request_id, None)
    return True
