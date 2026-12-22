"""A portfolio read sent to the device says why the in-pod mirror was skipped.

Live Dev 2026-12-21: a read went to the device and took 11.9 s, and nothing
logged why the agent's own mirror (under 50 ms) did not answer it. The device
route now logs a content-free reason code and the section name, never values.
"""

from __future__ import annotations

import logging
from typing import Any

import pytest
from google.adk.events import Event
from google.genai import types as genai_types

from hushh_mcp.one_adk.native_portfolio_context import NativePortfolioContext

_HOLDING = {"ticker": "NVDA", "quantity": 3, "market_value": 4321.0}


def _read_event(*, source: str = "active", section: str = "holdings") -> Event:
    return Event(
        author="one",
        partial=False,
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="call-port-1",
                        name="read_portfolio_context",
                        args={"section": section, "source": source, "detail": "expanded"},
                    )
                )
            ],
        ),
    )


def _route(context: NativePortfolioContext, event: Event, caplog) -> str | None:
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="hushh_mcp.one_adk.native_portfolio_context"):
        frame = context.offer(event)
    context.finish()
    lines = [r.getMessage() for r in caplog.records if "portfolio_read_route" in r.getMessage()]
    if frame is None:
        assert lines == []
        return None
    assert len(lines) == 1
    return lines[0]


async def _no_mirror(_owner: str) -> dict[str, Any] | None:
    return None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("context_kwargs", "event_kwargs", "reason"),
    [
        ({}, {}, "no_mirror_path"),
        ({"mirror_reader": _no_mirror}, {"source": "last_card"}, "source_not_active"),
        ({"prefetched_mirror": {"owner_id": "owner-1"}}, {}, "no_snapshot"),
        (
            {"prefetched_mirror": {"portfolio_snapshot": {"allocation": {}}}},
            {},
            "section_missing",
        ),
        (
            {"prefetched_mirror": {"portfolio_snapshot": {"holdings": {"positions": []}}}},
            {},
            "holdings_empty",
        ),
    ],
)
async def test_a_device_read_logs_why_the_mirror_was_skipped(
    caplog, context_kwargs, event_kwargs, reason
) -> None:
    context = NativePortfolioContext("owner-1", "thread-1", "run-1", b"bind", **context_kwargs)

    line = _route(context, _read_event(**event_kwargs), caplog)

    assert line == f"finance.portfolio_read_route route=device section=holdings reason={reason}"


@pytest.mark.asyncio
async def test_a_read_the_mirror_answers_goes_nowhere_and_logs_nothing(caplog) -> None:
    mirror = {"owner_id": "owner-1", "portfolio_snapshot": {"holdings": {"positions": [_HOLDING]}}}
    context = NativePortfolioContext(
        "owner-1", "thread-1", "run-1", b"bind", prefetched_mirror=mirror
    )

    assert _route(context, _read_event(), caplog) is None


@pytest.mark.asyncio
async def test_the_route_line_carries_no_portfolio_values(caplog) -> None:
    mirror = {"portfolio_snapshot": {"holdings": {"positions": []}, "secret": "owner-1 4321"}}
    context = NativePortfolioContext(
        "owner-1", "thread-1", "run-1", b"bind", prefetched_mirror=mirror
    )

    line = _route(context, _read_event(), caplog)

    assert line is not None
    for private in ("owner-1", "thread-1", "4321", "NVDA", "call-port-1"):
        assert private not in line
