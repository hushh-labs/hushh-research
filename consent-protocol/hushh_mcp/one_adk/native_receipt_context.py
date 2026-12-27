# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""One-use reads of saved receipts or account identity inside a live private chat turn.

The receipts are sealed on the owner's device, so the agent asks the device that
opened this turn and waits. The closed result reaches one model step through
``receipt_before_model``, which also turns every tool off for that answer. The
saved tool response stays value-free.
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field
from secrets import compare_digest, token_hex
from typing import Any

from google.adk.events import Event
from google.adk.tools import BaseTool, ToolContext
from google.genai import types

from hushh_mcp.one_adk.account_context_contract import (
    ACCOUNT_CONTEXT_DESCRIPTION,
    ACCOUNT_CONTEXT_PARAMETERS,
    ACCOUNT_CONTEXT_TOOL,
)
from hushh_mcp.one_adk.external_read_boundary import allow_receipt_search
from hushh_mcp.one_adk.inbox_receipt_result import SCHEMA, validate_inbox_receipt_result
from hushh_mcp.one_adk.queued_input import registry
from hushh_mcp.one_adk.receipt_client_tools import (
    PRIVATE_RESULT_SECONDS,
    RECEIPT_TOOL_NAMES,
    STATE_RECEIPT_PENDING,
    STATE_RECEIPT_RESULT,
    validate_request,
    validate_result,
)
from hushh_mcp.one_adk.receipt_result_contract import (
    RECEIPT_FUNCTION_DESCRIPTIONS,
    receipt_parameters,
    unavailable_receipt_result,
)
from hushh_mcp.one_adk.request_secrets import consume_request_secret, store_request_secret

# A device with nothing saved yet syncs first, for up to 45 s (RECEIPT_SYNC_BUDGET_MS).
RECEIPT_READ_TIMEOUT = 60
_RECURRING_RULE = (
    ' For subscriptions, bills that repeat or price rises, use group_by "recurring" with a '
    "limit of 25: it always covers the past year and gives the same list as Recurring in Mail "
    "receipts. next_date is an estimate from past dates. went_up compares with previous_amount. "
    "A null last_date is a cost the owner added themselves."
)
_MAX_READS = 4
_UNAVAILABLE = {"status": "unavailable", "content_redacted": True}
# Not marked content_redacted: One drops those as old replies, and never saw this one.
_SEARCH_MAIL = {
    "status": "search_mail_next",
    "message": (
        "The saved receipts may not cover this yet. Without asking the owner, call "
        "gmail_scan_receipts now with after_date set to this from_date, before_date to this "
        "to_date, and the same timezone, then answer from what it finds. Only if that cannot "
        "read Gmail, call this function again for the saved receipts. Never mix the two totals. "
        "Answer in a sentence or two, then a short list of shop, date and amount, without a table, "
        "headings or a coverage section. When a shop and a card or payment service both wrote "
        "about one payment, list and count it once, and leave out payments to a card, statements, "
        "coupons and anything that is not a purchase. An order_update titled as a receipt or order "
        "confirmation is a purchase. Quote a total only from the scan result, and never add "
        "amounts yourself. If a shop and a card service both wrote about one payment, say the "
        "total may count it twice. If the search did not reach every date, say once which dates it covers."
    ),
}


@dataclass
class _Read:
    call_id: str
    name: str
    request: dict[str, Any]
    result: asyncio.Future[dict]
    admitted: bool = False


@dataclass
class _Batch:
    """Reads the model asked for together. They share one handoff to the next step."""

    reads: list[_Read] = field(default_factory=list)
    handoff: str = ""
    search_mail: bool = False


_pending: dict[str, tuple[NativeReceiptContext, _Read]] = {}


def _incomplete(read: _Read) -> bool:
    """An Inbox answer with no payment in it, or one whose older receipts are still being read."""
    result = read.result.result()
    return (
        result.get("schema") == SCHEMA
        and result["status"] == "ok"
        and "counted" in result
        and (result["still_reading"] or not result["counted"])
    )


def _not_read(read: _Read) -> dict:
    if read.name == ACCOUNT_CONTEXT_TOOL:
        return {"status": "unavailable", "reason": "identity_unavailable"}
    return unavailable_receipt_result(read.name, read.request, "receipt_snapshot_unavailable")


class NativeReceiptContext:
    """One call-bound device channel, with independent capabilities for each read."""

    def __init__(
        self,
        owner: str,
        thread: str,
        run: str,
        binding: bytes,
        *,
        receipts: bool = True,
        account: bool = False,
    ) -> None:
        self._tools = RECEIPT_TOOL_NAMES if receipts else frozenset()
        if account:
            self._tools = self._tools | {ACCOUNT_CONTEXT_TOOL}
        self.owner, self.thread, self.run = owner, thread, run
        self._binding = binding
        self._batches: dict[str, _Batch] = {}
        self._request_ids: list[str] = []
        self._expiries: list[asyncio.TimerHandle] = []
        self._handoffs: list[str] = []
        self._sent_to_mail = False
        self._max_reads = _MAX_READS
        self._finished = False

    def tools(self) -> list[BaseTool]:
        return [NativeReceiptTool(self, name) for name in sorted(self._tools)]

    def offer(self, event: Event) -> bytes | None:
        if event.author != "one" or event.partial or self._finished:
            return None
        batch = _Batch()
        frames: list[bytes] = []
        for call in event.get_function_calls():
            if call.name not in self._tools or not call.id or call.id in self._batches:
                continue
            if len(self._request_ids) >= self._max_reads:
                break
            try:
                request = validate_request(call.name, dict(call.args or {}))
            except (ValueError, KeyError, TypeError):
                continue
            loop = asyncio.get_running_loop()
            read = _Read(call.id, call.name, request, loop.create_future())
            request_id = token_hex(24)
            batch.reads.append(read)
            self._batches[call.id] = batch
            self._request_ids.append(request_id)
            _pending[request_id] = (self, read)
            self._expiries.append(loop.call_later(RECEIPT_READ_TIMEOUT, _expire, request_id))
            payload = json.dumps(
                {
                    "requestId": request_id,
                    "tool": call.name,
                    "request": request,
                    **({"inboxReceipts": True} if call.name in RECEIPT_TOOL_NAMES else {}),
                },
                separators=(",", ":"),
            )
            frames.append(f"event: receipt_context\ndata: {payload}\n\n".encode())
        return b"".join(frames) or None

    def finish(self) -> None:
        self._finished = True
        for request_id in self._request_ids:
            _expire(request_id)
        for timer in self._expiries:
            timer.cancel()
        for reference in self._handoffs:
            consume_request_secret(reference)
        self._batches.clear()

    async def read(self, name: str, args: dict, tool_context: ToolContext) -> dict[str, Any]:
        call_id = tool_context.function_call_id or ""
        batch = self._batches.get(call_id)
        read = (
            next((item for item in batch.reads if item.call_id == call_id), None) if batch else None
        )
        if (
            batch is None
            or read is None
            or tool_context.user_id != self.owner
            or read.name != name
            or read.request != validate_request(name, args)
        ):
            return dict(_UNAVAILABLE)
        read.admitted = True
        # Parallel reads write one state key, so each waits for the whole batch and
        # hands over the same reference; otherwise the last write would drop the rest.
        await asyncio.gather(*(asyncio.shield(item.result) for item in batch.reads))
        if self._finished or registry.stop_requested(self.owner, self.thread, self.run):
            return dict(_UNAVAILABLE)
        if not batch.handoff and not self._sent_to_mail:
            # Values turn every tool off for the answer, so a search has to come before them.
            # Once in a turn: the next read hands over whatever the device has. Account facts
            # are not in Gmail, so a read beside them is answered from what the device has.
            self._sent_to_mail = batch.search_mail = any(map(_incomplete, batch.reads)) and all(
                item.name != ACCOUNT_CONTEXT_TOOL for item in batch.reads
            )
            if batch.search_mail:
                self._max_reads += len(batch.reads)  # They gave no values, so they may be repeated.
        if batch.search_mail:
            ids = {item.call_id for item in batch.reads}
            pending = dict(tool_context.state.get(STATE_RECEIPT_PENDING) or {})
            tool_context.state[STATE_RECEIPT_PENDING] = {
                key: value for key, value in pending.items() if key not in ids
            }
            allow_receipt_search(tool_context, len(batch.reads))
            return dict(_SEARCH_MAIL)
        if not batch.handoff:
            batch.handoff = store_request_secret(
                json.dumps(
                    {
                        "owner": self.owner,
                        "conversation": self.thread,
                        "results": [
                            {
                                "call_id": item.call_id,
                                "operation": item.name,
                                "result": item.result.result(),
                            }
                            for item in batch.reads
                            if item.admitted
                        ],
                    }
                ),
                ttl_seconds=PRIVATE_RESULT_SECONDS,
            )
            self._handoffs.append(batch.handoff)
        tool_context.state[STATE_RECEIPT_RESULT] = batch.handoff
        if name == ACCOUNT_CONTEXT_TOOL and read.result.result().get("status") == "ok":
            from hushh_mcp.one_adk.chat_task_state import record_account_read

            record_account_read(tool_context.state)
        return {"status": "read_complete", "content_redacted": True}


class NativeReceiptTool(BaseTool):
    """A closed device read, answered only by the device that opened this turn."""

    def __init__(self, context: NativeReceiptContext, name: str) -> None:
        description = (
            ACCOUNT_CONTEXT_DESCRIPTION
            if name == ACCOUNT_CONTEXT_TOOL
            else RECEIPT_FUNCTION_DESCRIPTIONS[name]
            + " Updated clients use the Inbox receipt calculation for dates within the last 12 months, including owner-confirmed amounts and refunds. Use merchant grouping for totals and request the entire range in one call. Say when coverage is partial. If still_reading is true, older receipts are still being read: say the total is not complete yet and to ask again in a while. Category, product and attention details may be unavailable."
            + (_RECURRING_RULE if name == "receipt_spending" else "")
        )
        super().__init__(name=name, description=description)
        self._context = context

    def _get_declaration(self) -> types.FunctionDeclaration:
        return types.FunctionDeclaration(
            name=self.name,
            description=self.description,
            parameters_json_schema=(
                ACCOUNT_CONTEXT_PARAMETERS
                if self.name == ACCOUNT_CONTEXT_TOOL
                else receipt_parameters(self.name, attention=True, recurring=True)
            ),
        )

    async def run_async(self, *, args: dict[str, Any], tool_context: ToolContext) -> Any:
        return await self._context.read(self.name, args, tool_context)


def _expire(request_id: str) -> None:
    entry = _pending.pop(request_id, None)
    if entry is not None and not entry[1].result.done():
        entry[1].result.set_result(_not_read(entry[1]))


def resolve_native_receipt(
    *, owner: str, thread: str, run: str, request_id: str, binding: bytes, result: object
) -> bool:
    """Accept the device's one result for a waiting read, or refuse it."""
    entry = _pending.get(request_id)
    if entry is None:
        return False
    context, read = entry
    if (
        (context.owner, context.thread, context.run) != (owner, thread, run)
        or not compare_digest(context._binding, binding)
        or registry.stop_requested(owner, thread, run)
        or read.result.done()
    ):
        return False
    try:
        if (
            read.name in RECEIPT_TOOL_NAMES
            and isinstance(result, dict)
            and result.get("schema") == SCHEMA
        ):
            validated = validate_inbox_receipt_result(read.name, read.request, result)
        else:
            validated = validate_result(read.name, read.request, result)
    except (ValueError, KeyError, TypeError):
        # The device sends one result. Answer now rather than wait out the limit.
        _expire(request_id)
        raise ValueError("Receipt result is invalid.") from None
    _pending.pop(request_id, None)
    read.result.set_result(validated)
    return True
