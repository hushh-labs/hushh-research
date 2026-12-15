"""Unit tests for #10829 PR-1C encrypted in-pod financial mirrors and parallel batching."""

from __future__ import annotations

import json
import sys
import time
from types import SimpleNamespace

if sys.platform == "win32" and "fcntl" not in sys.modules:
    sys.modules["fcntl"] = SimpleNamespace(  # type: ignore[assignment]
        LOCK_EX=2,
        LOCK_SH=1,
        LOCK_NB=4,
        LOCK_UN=8,
        flock=lambda *_args, **_kwargs: None,
    )

import pytest
from google.adk.events import Event
from google.genai import types as genai_types

from hushh_mcp.one_adk import agui_turn_timing
from hushh_mcp.one_adk.native_plaid_context import NativePlaidContext
from hushh_mcp.one_adk.native_portfolio_context import (
    STATE_IN_POD_PORTFOLIO_MIRROR,
    NativePortfolioContext,
)
from hushh_mcp.one_adk.plaid_connector_tools import STATE_PLAID_RESULT
from hushh_mcp.one_adk.prompt_kernel import _build_finance_cue
from hushh_mcp.one_adk.receipt_client_tools import STATE_RECEIPT_RESULT
from hushh_mcp.one_adk.request_secrets import resolve_request_secret
from hushh_mcp.services.pod_pkm_store import extract_financial_mirror_projection


@pytest.mark.asyncio
async def test_in_pod_financial_mirror_serves_portfolio_and_plaid_zero_bounce_with_owner_isolation(
    monkeypatch,
):
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")

    raw_snapshot = {
        "user_id": "owner-1",
        "domain": "financial",
        "content_revision": 7,
        "manifest": {
            "summary_projection": {
                "observation_date": "2021-10-31",
                "currency": "USD",
                "portfolio_snapshot": {
                    "source": "statement",
                    "as_of": "2021-10-31",
                    "currency": "USD",
                    "total_value": 410018.75,
                    "cash_value": 18450.0,
                    "access_token": "plaid-secret-should-be-stripped",
                    "holdings": {
                        "positions": [
                            {
                                "ticker": "NVDA",
                                "name": "NVIDIA Corp 123456789012",
                                "currency": "USD",
                                "market_value": 34752.0,
                            }
                        ],
                        "total_count": 1,
                        "matched_count": 1,
                    },
                },
                "financial.derived_v1": {
                    "computed_at": "2026-12-12T00:00:00Z",
                    "institution_count": 2,
                    "account_count": 3,
                    "net_worth": {"value": 450000.0},
                    "plaid_token": "access-sandbox-forbidden",
                },
                "nws_report": {
                    "policyVersion": "plaid-nws-v1",
                    "score": 812,
                    "netWorth": 450000.0,
                    "history": "historical",
                    "activeWeight": 1000,
                },
            }
        },
    }

    # Owner mismatch negative control fails closed.
    with pytest.raises(PermissionError, match="pod_pkm_owner_mismatch"):
        extract_financial_mirror_projection(raw_snapshot, owner_user_id="other-owner")

    mirror = extract_financial_mirror_projection(raw_snapshot, owner_user_id="owner-1")
    assert mirror is not None
    assert mirror["observation_date"] == "2021-10-31"
    assert mirror["is_stale_gt_30d"] is True
    assert mirror["currency"] == "USD"
    assert mirror["untrusted_data"] is True
    assert mirror["instruction_authority"] == "none"
    serialized_mirror = json.dumps(mirror)
    assert "plaid-secret-should-be-stripped" not in serialized_mirror
    assert "access-sandbox-forbidden" not in serialized_mirror
    assert "123456789012" not in serialized_mirror
    assert "[redacted-number]" in serialized_mirror
    assert mirror["nws_report"]["score"] == 812

    # Mixed currency negative control never merges USD and INR.
    mixed = extract_financial_mirror_projection(
        {
            "user_id": "owner-1",
            "manifest": {
                "summary_projection": {
                    "portfolio_snapshot": {"currencies": ["USD", "INR"], "total_value": 100.0}
                }
            },
        },
        owner_user_id="owner-1",
    )
    assert mixed is not None and mixed["currency"] is None

    # Parallel multi-tool wave resolves in-pod with ZERO SSE bounce and 0.0 portfolio_bounce_ms.
    timing = agui_turn_timing.TurnTiming(head="one", run="mirr0001", started_at=time.perf_counter())
    token = agui_turn_timing._CURRENT_TURN.set(timing)
    try:
        portfolio_ctx = NativePortfolioContext(
            "owner-1", "thread-1", "run-1", b"bind", prefetched_mirror=mirror
        )
        parallel_event = Event(
            author="one",
            partial=False,
            content=genai_types.Content(
                role="model",
                parts=[
                    genai_types.Part(
                        function_call=genai_types.FunctionCall(
                            id="call-port-1",
                            name="read_portfolio_context",
                            args={"section": "holdings", "source": "active", "detail": "expanded"},
                        )
                    ),
                    genai_types.Part(
                        function_call=genai_types.FunctionCall(
                            id="call-quote-1",
                            name="get_market_quotes",
                            args={"tickers": ["NVDA"]},
                        )
                    ),
                ],
            ),
        )
        assert portfolio_ctx.offer(parallel_event) is None
        tool_state: dict[str, object] = {}
        tctx = SimpleNamespace(user_id="owner-1", function_call_id="call-port-1", state=tool_state)
        res = await portfolio_ctx.read_portfolio_context(
            "holdings",
            "active",
            "expanded",
            tctx,  # type: ignore[arg-type]
        )
        assert res["status"] == "read_complete"
        assert res["mirror_source"] == "pod_pkm_store"
        assert res["is_stale_gt_30d"] is True
        assert res["observation_date"] == "2021-10-31"
        assert timing.portfolio_bounce_ms == 0.0
        handoff = resolve_request_secret(str(tool_state[STATE_RECEIPT_RESULT]))
        assert handoff is not None and "410018.75" in handoff

        # Wrong caller user_id fails closed.
        foreign_ctx = SimpleNamespace(user_id="attacker", function_call_id="call-port-1", state={})
        denied = await portfolio_ctx.read_portfolio_context(
            "holdings",
            "active",
            "expanded",
            foreign_ctx,  # type: ignore[arg-type]
        )
        assert denied["status"] == "unavailable"

        # Plaid + verbatim NWS resolves in-pod with zero browser bounce.
        plaid_ctx = NativePlaidContext(
            "owner-1", "thread-1", "run-1", b"bind", prefetched_mirror=mirror
        )
        plaid_state: dict[str, object] = {}
        pctx = SimpleNamespace(
            user_id="owner-1", function_call_id="call-plaid-1", state=plaid_state
        )
        plaid_res = await plaid_ctx.read_plaid_financial_posture(
            pctx,
            include_nws=True,  # type: ignore[arg-type]
        )
        assert plaid_res["status"] == "ok"
        assert plaid_res["mirror_source"] == "pod_pkm_store"
        assert plaid_res["has_nws_report"] is True
        assert plaid_res["institution_count"] == 2
        plaid_handoff = resolve_request_secret(str(plaid_state[STATE_PLAID_RESULT]))
        assert plaid_handoff is not None and '"score": 812' in plaid_handoff

        # Prompt kernel lifts serial lock when in-pod mirror is active.
        cue_state = {
            "temp:one_native_visual_chat": True,
            "temp:one_native_portfolio_read": True,
            STATE_IN_POD_PORTFOLIO_MIRROR: True,
        }
        cue = _build_finance_cue(cue_state.get, typed_finance_chat=True)
        assert "read_portfolio_context alone" not in cue.lower()
        assert "batch it in parallel" in cue
        cue_state[STATE_IN_POD_PORTFOLIO_MIRROR] = False
        cold = _build_finance_cue(cue_state.get, typed_finance_chat=True)
        assert "read_portfolio_context alone" in cold
        assert "batch it in parallel" not in cold
    finally:
        agui_turn_timing._CURRENT_TURN.reset(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("ids", [("a", "b"), (None, None), ("repeat", "repeat")])
@pytest.mark.parametrize("reverse", [False, True])
async def test_overlapping_optimizer_cards_are_single_use_per_read(monkeypatch, ids, reverse):
    from hushh_mcp.one_adk import native_portfolio_context as portfolio
    from hushh_mcp.one_adk.finance_accelerator_plugin import STATE_FINANCE_ROUTE_ID
    from hushh_mcp.one_adk.native_chat_output import _finance_tool_a2ui_surfaces

    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    monkeypatch.setattr(portfolio, "_ephemeral_mirrors", {})
    monkeypatch.setattr(portfolio, "_pending_optimizer_surfaces", {})

    async def stage(symbol, call_id):
        position = {
            "ticker": symbol,
            "name": "Synthetic holding",
            "currency": "USD",
            "market_value": 100.0,
            "cost_basis": 125.0,
            "unrealized_gain": -25.0,
        }
        mirror = {
            "owner_id": "owner",
            "observation_date": "2026-11-30",
            "currency": "USD",
            "portfolio_snapshot": {
                "total_value": 120.0,
                "cash_value": 20.0,
                "holdings": {"positions": [position]},
            },
        }
        context = NativePortfolioContext("owner", symbol, symbol, b"test", prefetched_mirror=mirror)
        tool = SimpleNamespace(
            user_id="owner",
            function_call_id=call_id,
            state={STATE_FINANCE_ROUTE_ID: "finance.portfolio_optimize"},
        )
        try:
            return await context.read_portfolio_context("holdings", "active", "expanded", tool)
        finally:
            context.finish()

    def losers(result):
        cards = _finance_tool_a2ui_surfaces("read_portfolio_context", result, "read_complete")
        return [row["symbol"] for row in cards[0]["createSurface"]["dataModel"].get("losers", [])]

    first = await stage("AAA", ids[0])
    second = await stage("BBB", ids[1])
    if reverse:
        assert (losers(second), losers(first)) == (["BBB"], ["AAA"])
    else:
        assert (losers(first), losers(second)) == (["AAA"], ["BBB"])
    assert losers(first) == losers(second) == []
