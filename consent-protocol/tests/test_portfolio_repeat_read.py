"""A repeat portfolio read in the same conversation does not ask the phone again.

Live Dev 2026-12-22: 3 of 3 portfolio reads went to the phone because the
in-pod mirror is never written (#10829), and a repeat read in one conversation
paid the 1.8 s phone round trip again. The last validated phone answer to the
exact same request is now reused for 5 minutes, bound to owner and conversation,
kept at statement basis so live prices are applied fresh on every answer.
"""

from __future__ import annotations

import asyncio
import json
import logging
from types import SimpleNamespace
from typing import Any

import pytest
from google.adk.events import Event
from google.genai import types as genai_types

from hushh_mcp.one_adk import finance_live_valuation, native_portfolio_context
from hushh_mcp.one_adk.native_portfolio_context import (
    STATE_IN_POD_PORTFOLIO_MIRROR,
    NativePortfolioContext,
    recent_device_read,
    resolve_native_portfolio,
)

LOGGER = "hushh_mcp.one_adk.native_portfolio_context"
_HOLDINGS_FACTS: dict[str, Any] = {
    "status": "ok",
    "selection": "active",
    "source": "statement",
    "date_kind": "statement_end",
    "as_of": "2026-10-31",
    "currency": "USD",
    "holdings": {
        "positions": [
            {
                "ticker": "TEST1",
                "name": "SYNTHETIC_PORTFOLIO",
                "currency": "USD",
                "market_value": 100.0,
                "quantity": 2.0,
            }
        ],
        "total_count": 1,
        "matched_count": 1,
        "investment_rows": 1,
        "unique_tickers": 1,
    },
}


def _event(call_id: str, **args: str) -> Event:
    query = {"section": "holdings", "source": "active", "detail": "expanded", **args}
    return Event(
        author="one",
        partial=False,
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id=call_id, name="read_portfolio_context", args=query
                    )
                )
            ],
        ),
    )


def _tool(owner: str, call_id: str) -> Any:
    return SimpleNamespace(user_id=owner, function_call_id=call_id, state={})


@pytest.fixture(autouse=True)
def _no_live_quotes(monkeypatch: pytest.MonkeyPatch) -> None:
    async def none(_symbols: list[str]) -> dict[str, Any]:
        return {}

    monkeypatch.setattr(finance_live_valuation, "live_quotes", none)


async def _phone_read(owner: str = "owner", thread: str = "thread") -> dict:
    """One full read that goes to the phone and comes back validated."""
    context = NativePortfolioContext(owner, thread, "run-1", b"binding")
    try:
        frame = context.offer(_event("call-1"))
        assert frame is not None and frame.startswith(b"event: portfolio_context\n")
        request_id = json.loads(frame.split(b"data: ", 1)[1])["requestId"]
        read = asyncio.create_task(
            context.read_portfolio_context("holdings", "active", "expanded", _tool(owner, "call-1"))
        )
        await asyncio.sleep(0)
        assert resolve_native_portfolio(
            owner=owner,
            thread=thread,
            run="run-1",
            request_id=request_id,
            binding=b"binding",
            result=_HOLDINGS_FACTS,
        )
        return await read
    finally:
        context.finish()


async def _next_turn(caplog, owner="owner", thread="thread", **args) -> tuple[Any, Any, Any]:
    context = NativePortfolioContext(owner, thread, "run-2", b"binding")
    tool = _tool(owner, "call-2")
    try:
        caplog.clear()
        with caplog.at_level(logging.INFO, logger=LOGGER):
            frame = context.offer(_event("call-2", **args))
        answer = None
        if frame is None:
            answer = await context.read_portfolio_context(
                "holdings", "active", "expanded", tool, **args
            )
        return frame, answer, tool
    finally:
        context.finish()


@pytest.mark.asyncio
async def test_a_repeat_read_in_the_conversation_does_not_ask_the_phone(caplog) -> None:
    first = await _phone_read()
    assert first["status"] == "read_complete"

    frame, answer, tool = await _next_turn(caplog)

    assert frame is None
    assert answer["status"] == "read_complete"
    assert answer["mirror_source"] == "recent_device_read"
    assert "route=recent_read section=holdings" in caplog.text
    served = tool.state[STATE_IN_POD_PORTFOLIO_MIRROR]
    assert served["holdings"]["positions"][0]["ticker"] == "TEST1"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("owner", "thread", "args"),
    [
        ("someone-else", "thread", {}),
        ("owner", "another-thread", {}),
        ("owner", "thread", {"ticker": "TEST1"}),
    ],
)
async def test_another_owner_conversation_or_question_still_asks_the_phone(
    caplog, owner, thread, args
) -> None:
    await _phone_read()

    frame, answer, _ = await _next_turn(caplog, owner=owner, thread=thread, **args)

    assert frame is not None and frame.startswith(b"event: portfolio_context\n")
    assert answer is None


@pytest.mark.asyncio
async def test_after_five_minutes_the_phone_is_asked_again(caplog, monkeypatch) -> None:
    await _phone_read()
    clock = native_portfolio_context.time.monotonic() + 301.0
    monkeypatch.setattr(native_portfolio_context.time, "monotonic", lambda: clock)

    frame, _, _ = await _next_turn(caplog)

    assert frame is not None


@pytest.mark.asyncio
async def test_the_copy_keeps_statement_prices_and_reprices_each_answer(monkeypatch) -> None:
    async def quote(symbols: list[str]) -> dict[str, Any]:
        return {
            s: {"price": 75.0, "currency": "USD", "as_of": "2026-12-22T00:00:00Z"} for s in symbols
        }

    monkeypatch.setattr(finance_live_valuation, "live_quotes", quote)
    await _phone_read()

    kept = recent_device_read(
        "owner", "thread", {"section": "holdings", "source": "active", "detail": "expanded"}
    )

    row = kept["holdings"]["positions"][0]
    assert row["market_value"] == 100.0
    assert "live_price" not in row


@pytest.mark.asyncio
async def test_an_unavailable_phone_answer_is_not_kept() -> None:
    request = {"section": "holdings", "source": "active", "detail": "expanded"}
    native_portfolio_context.remember_device_read(
        "owner", "thread", request, {"status": "unavailable", "reason": "source_unavailable"}
    )

    assert recent_device_read("owner", "thread", request) is None


@pytest.mark.asyncio
async def test_the_saved_store_copy_still_wins_when_it_exists(caplog) -> None:
    await _phone_read()
    mirror = {
        "owner_id": "owner",
        "observation_date": "2026-10-31",
        "portfolio_snapshot": {
            "source": "statement",
            "holdings": {
                "positions": [
                    {
                        "ticker": "TEST9",
                        "name": "SYNTHETIC_STORE",
                        "currency": "USD",
                        "market_value": 9.0,
                    }
                ],
                "total_count": 1,
                "matched_count": 1,
            },
        },
    }
    context = NativePortfolioContext(
        "owner", "thread", "run-3", b"binding", prefetched_mirror=mirror
    )
    tool = _tool("owner", "call-3")
    try:
        assert context.offer(_event("call-3")) is None
        answer = await context.read_portfolio_context("holdings", "active", "expanded", tool)
    finally:
        context.finish()

    assert answer["mirror_source"] == "pod_pkm_store"
    assert "route=recent_read" not in caplog.text
