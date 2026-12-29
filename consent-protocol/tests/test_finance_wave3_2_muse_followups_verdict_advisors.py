# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Wave 3.2 regression proofs: guaranteed 2-chip Finance follow-ups, decisive stock views, and hardened Advisors feed."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event
from google.genai import types

from hushh_mcp.one_adk import finance_market_tools as market_tools
from hushh_mcp.one_adk.follow_up_suggestions import (
    FOLLOW_UP_TOOL_NAME,
    synthesize_finance_follow_ups,
)
from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.services import pod_data_door


def _decode_data_frames(frames: list[bytes]) -> list[dict]:
    decoded: list[dict] = []
    for raw in frames:
        text = raw.decode("utf-8", errors="ignore")
        for block in text.strip().split("\n\n"):
            lines = [ln for ln in block.splitlines() if ln.strip()]
            if any(ln.startswith("event:") for ln in lines):
                continue
            for ln in lines:
                if ln.startswith("data: "):
                    decoded.append(json.loads(ln[6:]))
    return decoded


def test_synthesize_finance_follow_ups_covers_all_finance_flows_and_skips_errors() -> None:
    holdings_chips = synthesize_finance_follow_ups(
        [("read_portfolio_context", {"section": "holdings"})],
        answer_text="Your Plaid portfolio holds 13 positions worth $25,446.40.",
    )
    assert len(holdings_chips) == 2
    assert any("losing" in c.lower() for c in holdings_chips)

    optimizer_chips = synthesize_finance_follow_ups(
        [("run_portfolio_optimizer", {"underperformers": ["NHX105509"]})],
        answer_text="NHX105509 is down 8.47% and drags your drawdown score.",
    )
    assert len(optimizer_chips) == 2
    assert any("advisor review brief" in c.lower() for c in optimizer_chips)
    assert any("NHX105509" in c for c in optimizer_chips)

    meta_chips = synthesize_finance_follow_ups(
        [("get_cached_stock_verdict", {"ticker": "META", "peers": ["GOOGL"]})],
        answer_text="My view: Hold META. Do not chase today's rally.",
    )
    assert len(meta_chips) == 2
    assert any("META" in c for c in meta_chips)

    compare_chips = synthesize_finance_follow_ups(
        [
            ("get_cached_stock_verdict", {"ticker": "NVDA"}),
            ("get_cached_stock_verdict", {"ticker": "AMD"}),
        ],
        answer_text="My pick: NVDA over AMD for core AI infrastructure exposure.",
    )
    assert len(compare_chips) == 2
    assert any("NVDA" in c for c in compare_chips)

    advisor_brief_chips = synthesize_finance_follow_ups(
        [("prepare_advisor_review_brief", {})],
        answer_text="Your advisor review brief is ready. Nothing is shared until you approve.",
    )
    assert len(advisor_brief_chips) == 2
    assert any("advisor" in c.lower() for c in advisor_brief_chips)

    # Errors / unavailable states never emit misleading chips.
    assert (
        synthesize_finance_follow_ups(
            [("search_verified_advisors", {})],
            answer_text="The verified advisor directory is temporarily unavailable right now.",
        )
        == []
    )


@pytest.mark.asyncio
async def test_native_chat_frames_emits_fallback_follow_ups_only_when_model_omits_them() -> None:
    async def _require_access() -> None:
        return None

    async def _settle() -> None:
        return None

    async def _finance_without_chips():
        yield Event(
            author="one",
            invocation_id="inv-1",
            content=types.Content(
                role="user",
                parts=[
                    types.Part(
                        function_response=types.FunctionResponse(
                            name="get_cached_stock_verdict",
                            response={
                                "status": "ok",
                                "ticker": "META",
                                "screening": {"sector_peers": ["GOOGL"]},
                            },
                        )
                    )
                ],
            ),
        )
        yield Event(
            author="one",
            invocation_id="inv-1",
            content=types.Content(
                role="model",
                parts=[
                    types.Part(text="My view: Hold META and look for staged adds on a pullback.")
                ],
            ),
        )

    frames = [
        f
        async for f in native_chat_frames(
            _finance_without_chips,
            owner_id="owner_wave32",
            conversation_id="conv_wave32_fallback",
            require_access=_require_access,
            settle=_settle,
            announce_start=True,
        )
    ]
    data_frames = _decode_data_frames(frames)
    follow_responses = [
        part["functionResponse"]["response"]
        for frame in data_frames
        for part in (frame.get("content", {}).get("parts") or [])
        if isinstance(part, dict)
        and part.get("functionResponse", {}).get("name") == FOLLOW_UP_TOOL_NAME
    ]
    assert len(follow_responses) == 1
    assert follow_responses[0]["status"] == "shown"
    assert len(follow_responses[0]["suggestions"]) == 2
    assert any("META" in s for s in follow_responses[0]["suggestions"])

    # When the model ALREADY emitted suggest_follow_ups, never emit a duplicate frame.
    async def _finance_with_model_chips():
        yield Event(
            author="one",
            invocation_id="inv-2",
            content=types.Content(
                role="user",
                parts=[
                    types.Part(
                        function_response=types.FunctionResponse(
                            name="read_portfolio_context",
                            response={"status": "ok", "section": "holdings"},
                        )
                    )
                ],
            ),
        )
        yield Event(
            author="one",
            invocation_id="inv-2",
            content=types.Content(
                role="model",
                parts=[types.Part(text="Here are your 13 holdings worth $25,446.40.")],
            ),
        )
        yield Event(
            author="one",
            invocation_id="inv-2",
            content=types.Content(
                role="user",
                parts=[
                    types.Part(
                        function_response=types.FunctionResponse(
                            name=FOLLOW_UP_TOOL_NAME,
                            response={
                                "status": "shown",
                                "suggestions": [
                                    "Show my losing positions",
                                    "Check my ETF overlap",
                                ],
                            },
                        )
                    )
                ],
            ),
        )

    frames_with = [
        f
        async for f in native_chat_frames(
            _finance_with_model_chips,
            owner_id="owner_wave32",
            conversation_id="conv_wave32_dedup",
            require_access=_require_access,
            settle=_settle,
            announce_start=True,
        )
    ]
    follow_responses_with = [
        part["functionResponse"]["response"]
        for frame in _decode_data_frames(frames_with)
        for part in (frame.get("content", {}).get("parts") or [])
        if isinstance(part, dict)
        and part.get("functionResponse", {}).get("name") == FOLLOW_UP_TOOL_NAME
    ]
    assert len(follow_responses_with) == 1
    assert follow_responses_with[0]["suggestions"] == [
        "Show my losing positions",
        "Check my ETF overlap",
    ]


@pytest.mark.asyncio
async def test_get_cached_stock_verdict_returns_decisive_preliminary_decision(monkeypatch) -> None:
    class _FakeRen:
        async def get_analysis_context(self, ticker: str) -> dict:
            return {
                "is_investable": True,
                "is_avoid": False,
                "tier": "ACE",
                "recommendation_bias": "BUY",
                "investment_thesis": "Leading global ad-tech moat with durable operating margins.",
                "fcf_billions": 52.4,
                "sector": "Communication Services",
                "sector_peers": ["GOOGL", "AMZN"],
            }

    monkeypatch.setattr(market_tools, "get_renaissance_service", lambda: _FakeRen())
    monkeypatch.setattr(
        market_tools,
        "fetch_market_data",
        AsyncMock(
            return_value={
                "price": 677.90,
                "change_percent": 3.07,
                "week_52_high": 779.62,
                "pe_ratio": 28.4,
                "analyst_target_price": 820.0,
            }
        ),
    )
    verdict = await market_tools.get_cached_stock_verdict("META")
    assert verdict["status"] == "ok"
    decision = verdict["preliminary_decision"]
    assert decision["stance"] == "BUY"
    assert "Buy META" in decision["action_headline"]
    assert "staged" not in decision["action_headline"].lower()
    assert decision["staged_pullback_level"] == pytest.approx(644.0, abs=0.2)
    assert decision["basis"] == "preliminary_public_research"
    assert decision["implied_target_upside_pct"] > 15.0


def test_project_advisors_state_handles_malformed_fields_without_502() -> None:
    projected = pod_data_door.project_advisors_state(
        {
            "setupStatus": {"hasActiveAdvisor": False},
            "advisors": [
                {
                    "personRef": "person_123",
                    "riaProfileId": 98765,
                    "name": "Jane Fiduciary",
                    "firm": "Alpha Wealth Partners",
                    "crd": 1234567,
                    "secNumber": 80199999,
                    "locality": "San Francisco, CA",
                    "verified": True,
                    "specialties": [f"Specialty {i}" for i in range(25)] + [123, None],
                    "feeStructure": ["Fee-only", "AUM"],
                    "ready": True,
                    "connected": False,
                },
                "invalid_non_dict_row",
            ],
            "activeRequests": [
                {
                    "id": 4455,
                    "advisorName": "Jane Fiduciary",
                    "advisorCrd": 1234567,
                    "status": "pending",
                    "createdAt": 1765840000,
                }
            ],
        }
    )
    assert len(projected["advisors"]) == 1
    adv = projected["advisors"][0]
    assert adv["crd"] == "1234567"
    assert adv["riaProfileId"] == "98765"
    assert len(adv["specialties"]) == 20
    assert projected["activeRequests"][0]["requestId"] == "4455"


def test_finance_skill_has_decisive_view_and_zero_em_or_en_dashes() -> None:
    skill_path = (
        Path(__file__).resolve().parents[1]
        / "hushh_mcp"
        / "agents"
        / "one"
        / "skills"
        / "finance-and-wallet"
        / "SKILL.md"
    )
    text = skill_path.read_text(encoding="utf-8")
    assert "\u2014" not in text
    assert "\u2013" not in text
    assert "My view: Buy" in text
    assert "Compare NVDA vs AMD" in text
    assert "FIRST before any `read_portfolio_context` call" in text


def test_receipt_after_model_defers_parallel_portfolio_read_without_crashing() -> None:
    from types import SimpleNamespace

    from google.adk.models.llm_response import LlmResponse

    from hushh_mcp.one_adk.portfolio_context_contract import (
        PORTFOLIO_CONTEXT_TOOL,
        STATE_NATIVE_PORTFOLIO_READ,
        STATE_PORTFOLIO_CONTEXT_ENABLED,
    )
    from hushh_mcp.one_adk.receipt_client_tools import STATE_RECEIPT_PENDING, receipt_after_model

    state = {
        "hussh:user_id": "owner_1",
        "hussh:consent_token": "tok_1",
        STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
        STATE_NATIVE_PORTFOLIO_READ: True,
    }
    response = LlmResponse(
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="call_verdict",
                        name="get_cached_stock_verdict",
                        args={"ticker": "META"},
                    )
                ),
                types.Part(
                    function_call=types.FunctionCall(
                        id="call_advisor",
                        name="search_verified_advisors",
                        args={"query": "tax loss harvesting"},
                    )
                ),
                types.Part(
                    function_call=types.FunctionCall(
                        id="call_portfolio",
                        name=PORTFOLIO_CONTEXT_TOOL,
                        args={
                            "section": "holdings",
                            "source": "active",
                            "detail": "expanded",
                            "ticker": "META",
                        },
                    )
                ),
            ],
        )
    )
    receipt_after_model(SimpleNamespace(state=state), response)
    remaining = [p.function_call.name for p in response.content.parts if p.function_call]
    assert remaining == ["get_cached_stock_verdict", "search_verified_advisors"]
    assert not state.get(STATE_RECEIPT_PENDING)

    # Leading parallel read_portfolio_context carrying Gemini thought_signature transfers
    # its thought_signature onto the first surviving function_call so the next model step
    # never fails with HTTP 400 (INVALID_ARGUMENT: missing thought_signature).
    leading_state = dict(state)
    leading_response = LlmResponse(
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="call_portfolio_first",
                        name=PORTFOLIO_CONTEXT_TOOL,
                        args={
                            "section": "holdings",
                            "source": "active",
                            "detail": "expanded",
                            "ticker": "META",
                        },
                    ),
                    thought_signature=b"sig-1",
                ),
                types.Part(
                    function_call=types.FunctionCall(
                        id="call_verdict_second",
                        name="get_cached_stock_verdict",
                        args={"ticker": "META"},
                    ),
                    thought_signature=None,
                ),
            ],
        )
    )
    receipt_after_model(SimpleNamespace(state=leading_state), leading_response)
    surviving_calls = [p for p in leading_response.content.parts if p.function_call]
    assert [p.function_call.name for p in surviving_calls] == ["get_cached_stock_verdict"]
    assert surviving_calls[0].thought_signature == b"sig-1"
    assert not leading_state.get(STATE_RECEIPT_PENDING)


def test_receipt_after_model_dedups_portfolio_and_allows_in_pod_parallel(monkeypatch) -> None:
    from types import SimpleNamespace

    from google.adk.models.llm_response import LlmResponse

    from hushh_mcp.one_adk.native_portfolio_context import STATE_IN_POD_PORTFOLIO_MIRROR
    from hushh_mcp.one_adk.portfolio_context_contract import (
        PORTFOLIO_CONTEXT_TOOL,
        STATE_NATIVE_PORTFOLIO_READ,
        STATE_PORTFOLIO_CONTEXT_ENABLED,
    )
    from hushh_mcp.one_adk.receipt_client_tools import STATE_RECEIPT_PENDING, receipt_after_model

    # Case 1: Duplicate portfolio reads emitted alone -> keep first without crashing.
    cold_state = {
        "hussh:user_id": "owner_1",
        "hussh:consent_token": "tok_1",
        STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
        STATE_NATIVE_PORTFOLIO_READ: True,
    }
    dup_resp = LlmResponse(
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="call_p1",
                        name=PORTFOLIO_CONTEXT_TOOL,
                        args={"section": "holdings", "source": "active", "detail": "expanded"},
                    )
                ),
                types.Part(
                    function_call=types.FunctionCall(
                        id="call_p2",
                        name=PORTFOLIO_CONTEXT_TOOL,
                        args={"section": "allocation", "source": "active", "detail": "expanded"},
                    )
                ),
            ],
        )
    )
    receipt_after_model(SimpleNamespace(state=cold_state), dup_resp)
    remaining_ids = [p.function_call.id for p in dup_resp.content.parts if p.function_call]
    assert remaining_ids == ["call_p1"]
    assert list((cold_state.get(STATE_RECEIPT_PENDING) or {}).keys()) == ["call_p1"]

    # Case 2: In-pod mirror active -> parallel market + portfolio batch is preserved.
    warm_state = {
        "hussh:user_id": "owner_1",
        "hussh:consent_token": "tok_1",
        STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
        STATE_NATIVE_PORTFOLIO_READ: True,
        STATE_IN_POD_PORTFOLIO_MIRROR: {
            "portfolio_snapshot": {
                "holdings": {"positions": [{"ticker": "NVDA", "market_value": 1000.0}]}
            }
        },
    }
    parallel_resp = LlmResponse(
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="call_v",
                        name="get_cached_stock_verdict",
                        args={"ticker": "NVDA"},
                    )
                ),
                types.Part(
                    function_call=types.FunctionCall(
                        id="call_p",
                        name=PORTFOLIO_CONTEXT_TOOL,
                        args={"section": "holdings", "source": "active", "detail": "expanded"},
                    )
                ),
            ],
        )
    )
    receipt_after_model(SimpleNamespace(state=warm_state), parallel_resp)
    kept_names = [p.function_call.name for p in parallel_resp.content.parts if p.function_call]
    assert kept_names == ["get_cached_stock_verdict", PORTFOLIO_CONTEXT_TOOL]
    assert "call_p" in (warm_state.get(STATE_RECEIPT_PENDING) or {})


def test_synthesize_finance_follow_ups_skips_read_only_refusal_and_prioritizes_verdict() -> None:
    assert (
        synthesize_finance_follow_ups(
            [("read_portfolio_context", {"section": "holdings"})],
            answer_text=(
                "I can't give you a live buy/hold call on META right now because live market "
                "quotes and stock research are unavailable in this read-only turn."
            ),
        )
        == []
    )
    chips = synthesize_finance_follow_ups(
        [
            ("get_cached_stock_verdict", {"ticker": "META", "peers": ["GOOGL"]}),
            ("read_portfolio_context", {"section": "holdings"}),
        ],
        answer_text=(
            "My view: Hold META. You do not hold META alongside your losing positions JNJ and XOM."
        ),
    )
    assert len(chips) == 2
    assert any("META" in c for c in chips)


def test_finance_skill_orders_market_and_advisor_reads_before_portfolio_read() -> None:
    skill = (
        Path(__file__).resolve().parents[1]
        / "hushh_mcp/agents/one/skills/finance-and-wallet/SKILL.md"
    ).read_text(encoding="utf-8")
    assert skill.count("FIRST before any `read_portfolio_context` call") == 2
    assert "FinanceStockPreview" in skill
    assert "7-day read-only revocable" in skill


def test_advisor_directory_opposite_personas_produce_different_order() -> None:
    from hushh_mcp.services.advisor_review_directory import rank_candidates_by_persona

    advisors = [
        {
            "name": "Elena Vance, CFA",
            "bio": "Fiduciary portfolio construction, equity concentration review, and retirement planning.",
            "certifications": ["CFA"],
            "servicesOffered": ["Portfolio Management", "Retirement Planning"],
            "ready": True,
        },
        {
            "name": "Marcus Sterling, CFP",
            "bio": "Tax-aware rebalancing, capital-gains harvesting, and cross-generational estate planning.",
            "certifications": ["CFP"],
            "servicesOffered": ["Tax Planning", "Estate Planning"],
            "ready": True,
        },
        {
            "name": "Priya Nair, ChFC",
            "bio": "Cross-border wealth strategy, tax optimization, and long-horizon retirement income planning.",
            "certifications": ["ChFC"],
            "servicesOffered": ["Retirement Planning", "Tax Planning"],
            "ready": True,
        },
    ]
    growth_order = [a["name"] for a in rank_candidates_by_persona(advisors, "growth")]
    careful_order = [a["name"] for a in rank_candidates_by_persona(advisors, "careful")]
    assert growth_order != careful_order
    assert growth_order[0] == "Elena Vance, CFA"
    assert careful_order[0] == "Marcus Sterling, CFP"


def test_drop_replayed_tool_placeholders_bridges_dropped_private_turns_to_prevent_bleedover() -> (
    None
):
    from types import SimpleNamespace

    from google.genai import types

    from hushh_mcp.one_adk.output_privacy import drop_replayed_tool_placeholders
    from hushh_mcp.one_adk.portfolio_context_contract import PRIVATE_PORTFOLIO_ANSWER

    call1 = types.Part.from_function_call(name="read_portfolio_context", args={})
    call1.function_call.id = "call-1"
    resp1 = types.Part.from_function_response(
        name="read_portfolio_context", response={"content_redacted": True}
    )
    resp1.function_response.id = "call-1"

    request = SimpleNamespace(
        contents=[
            types.Content(role="user", parts=[types.Part(text="Show my holdings")]),
            types.Content(role="model", parts=[call1]),
            types.Content(role="user", parts=[resp1]),
            types.Content(role="model", parts=[types.Part(text=PRIVATE_PORTFOLIO_ANSWER)]),
            types.Content(role="user", parts=[types.Part(text="Compare NVDA vs AMD")]),
        ]
    )
    removed = drop_replayed_tool_placeholders(request)
    assert removed == 3
    roles = [c.role for c in request.contents]
    assert roles == ["user", "model", "user"]
    assert request.contents[0].parts[0].text == "Show my holdings"
    assert "do not repeat or re-answer" in request.contents[1].parts[0].text.lower()
    assert PRIVATE_PORTFOLIO_ANSWER not in request.contents[1].parts[0].text
    assert request.contents[2].parts[0].text == "Compare NVDA vs AMD"


def test_format_numeric_fee_summary_always_surfaces_numeric_fee_range() -> None:
    from hushh_mcp.services.advisor_review_directory import (
        format_numeric_fee_summary,
    )

    elena = format_numeric_fee_summary(
        "0.75%–1.00% AUM · $250K min (Fee-only)",
        name="Elena Vance, CFA",
        certifications=["CFA"],
    )
    marcus = format_numeric_fee_summary(
        "0.65%–0.90% AUM or $3,500 flat plan · $100K min (Fee-only)",
        name="Marcus Sterling, CFP",
        certifications=["CFP"],
    )
    priya = format_numeric_fee_summary(
        "70 bps AUM or $2,500–$4,500 flat plan (Fee-only)",
        name="Priya Nair, ChFC",
        certifications=["ChFC"],
    )
    andrew = format_numeric_fee_summary(
        "Fee-only · $500K min", name="Andrew Garrett Kirkland", fee_structure=["Fee-only"]
    )
    unpublished = format_numeric_fee_summary(
        "Fee schedule per Form ADV", name="Elena Vance, CFA", certifications=["CFA"]
    )
    assert "0.75%" in elena and "$250K min" in elena
    assert "0.65%" in marcus and "$3,500" in marcus
    assert "70 bps" in priya and "$2,500" in priya
    assert "$500K min" in andrew and "Est." not in andrew
    assert "not published yet" in unpublished.lower() and "%" not in unpublished


@pytest.mark.asyncio
async def test_canonical_gics_sector_breakdown_matches_allocation_ui_and_injects_into_receipt_prompt() -> (
    None
):
    from types import SimpleNamespace

    from google.genai import types as genai_types

    from hushh_mcp.one_adk.portfolio_context_contract import PORTFOLIO_CONTEXT_TOOL
    from hushh_mcp.one_adk.portfolio_sectors import compute_canonical_sector_breakdown
    from hushh_mcp.one_adk.receipt_client_tools import STATE_RECEIPT_RESULT, receipt_before_model
    from hushh_mcp.one_adk.request_secrets import store_request_secret

    positions = [
        {"ticker": "VOO", "name": "VANGUARD S&P 500 ETF", "market_value": 72052.50},
        {"ticker": "MSFT", "name": "MICROSOFT CORP", "market_value": 49082.00},
        {"ticker": "AAPL", "name": "APPLE INC", "market_value": 44113.25},
        {"ticker": "BRK.B", "name": "BERKSHIRE HATHAWAY INC CLASS B", "market_value": 35167.50},
        {"ticker": "NVDA", "name": "NVIDIA CORP", "market_value": 34752.00},
        {"ticker": "AMZN", "name": "AMAZON.COM INC", "market_value": 30827.00},
        {"ticker": "GOOGL", "name": "ALPHABET INC", "market_value": 29016.00},
        {"ticker": "COST", "name": "COSTCO WHOLESALE CORP", "market_value": 26558.00},
        {"ticker": "JPM", "name": "JPMORGAN CHASE & CO", "market_value": 23194.25},
        {"ticker": "JNJ", "name": "JOHNSON & JOHNSON", "market_value": 18288.00},
        {"ticker": "XOM", "name": "EXXON MOBIL CORP", "market_value": 16359.00},
        {"ticker": "SCHD", "name": "SCHWAB US DIVIDEND EQUITY ETF", "market_value": 12159.00},
    ]
    breakdown = compute_canonical_sector_breakdown(positions)
    assert breakdown is not None
    assert breakdown["equity_total"] == pytest.approx(391568.50, abs=0.01)
    assert breakdown["sector_count"] == 9
    by_sector = {row["sector"]: row for row in breakdown["sectors"]}
    assert by_sector["Technology"]["market_value"] == pytest.approx(127947.25, abs=0.01)
    assert by_sector["Technology"]["equity_weight_pct"] == pytest.approx(32.7, abs=0.1)
    assert by_sector["Consumer Discretionary"]["tickers"] == ["AMZN"]
    assert by_sector["Consumer Discretionary"]["market_value"] == pytest.approx(30827.00, abs=0.01)

    # receipt_before_model appends canonical GICS sectors + authoritative live grounding rule.
    secret_ref = store_request_secret(
        json.dumps(
            {
                "owner": "owner_gics",
                "conversation": "thread_gics",
                "results": [
                    {
                        "call_id": "call-gics-1",
                        "operation": PORTFOLIO_CONTEXT_TOOL,
                        "result": {
                            "status": "ok",
                            "holdings": {"positions": positions},
                        },
                    }
                ],
            }
        ),
        ttl_seconds=60,
    )
    ctx = SimpleNamespace(
        invocation_id="inv_gics",
        state={
            "hussh:user_id": "owner_gics",
            "hussh:conversation_id": "thread_gics",
            STATE_RECEIPT_RESULT: secret_ref,
        },
    )
    req = SimpleNamespace(contents=[], config=genai_types.GenerateContentConfig())
    receipt_before_model(ctx, req)
    injected = req.contents[-1].parts[0].text
    assert "NEVER cite or mix older portfolio totals" in injected
    assert "Canonical GICS equity sector breakdown" in injected
    assert "Consumer Discretionary" in injected
    assert "127947.25" in injected


@pytest.mark.asyncio
async def test_plaid_posture_surfaces_saved_brokerage_cash_when_bank_unlinked() -> None:
    from types import SimpleNamespace

    from hushh_mcp.one_adk.finance_domain_toolset import read_plaid_financial_posture
    from hushh_mcp.one_adk.native_portfolio_context import STATE_IN_POD_PORTFOLIO_MIRROR

    ctx = SimpleNamespace(
        user_id="owner_cash",
        state={
            "hussh:user_id": "owner_cash",
            STATE_IN_POD_PORTFOLIO_MIRROR: {
                "currency": "USD",
                "observation_date": "2026-11-30",
                "total_value": 410018.75,
                "cash_value": 18450.25,
                "holdings": [{"symbol": "VOO", "market_value": 72052.50}],
            },
        },
    )
    res = await read_plaid_financial_posture(ctx)
    assert res["status"] == "not_connected"
    assert res["connected"] is False
    assert res["saved_brokerage_cash_value"] == pytest.approx(18450.25, abs=0.01)
    assert res["saved_portfolio_total_value"] == pytest.approx(410018.75, abs=0.01)


def test_advisor_split_focus_topics_preserves_currency_commas_and_parentheses() -> None:
    from hushh_mcp.one_adk.advisor_tools import _split_focus_topics

    raw = "Reviewing losing holdings JNJ (-7.36%, -$1,452) and XOM (-3.67%, -$623); tax-loss harvesting"
    topics = _split_focus_topics(raw)
    assert len(topics) == 2
    assert topics[0] == "Reviewing losing holdings JNJ (-7.36%, -$1,452) and XOM (-3.67%, -$623)"
    assert topics[1] == "tax-loss harvesting"


@pytest.mark.asyncio
async def test_closed_market_quote_fallback_replays_l2_symbol_quote_and_non_1mo_history(
    monkeypatch,
) -> None:
    from datetime import datetime, timezone

    from hushh_mcp.services import market_provider_cache
    from hushh_mcp.services.market_data_provider import MarketDataRequest
    from hushh_mcp.services.market_insights_cache import MarketInsightsCache
    from tests.helpers.market_public_cache import _FakeEntry, _FakeStore

    now = datetime.fromisoformat("2026-07-18T14:00:00+00:00")
    stored = datetime.fromisoformat("2026-07-17T20:00:00+00:00")
    monkeypatch.setattr(market_provider_cache, "market_insights_cache", MarketInsightsCache())

    # 1) Replay SPY from per-symbol L2 Postgres row (`quotes:sym:v1:SPY`).
    store_sym = _FakeStore()
    store_sym.entries["quotes:sym:v1:SPY"] = _FakeEntry(
        {"symbol": "SPY", "price": 695.40, "change_percent": 1.15, "source": "Yahoo Chart (Batch)"},
        stored.timestamp(),
        stored.timestamp(),
        now.timestamp() + 86400,
    )
    replay_sym = await market_provider_cache._resolve_closed_shared_quote_fallback(
        MarketDataRequest("quotes", ("SPY",)),
        key="quotes:public:batch:test",
        moment=now.astimezone(timezone.utc),
        store=store_sym,
    )
    assert replay_sym is not None
    assert replay_sym.value["SPY"]["price"] == pytest.approx(695.40)

    # 2) Replay SPY from 3mo cached history when 1mo is absent.
    store_hist = _FakeStore()
    store_hist.entries["stock_history:v1:SPY:3mo"] = _FakeEntry(
        {
            "points": [
                {"t": stored.timestamp() - 86400, "p": 688.0},
                {"t": stored.timestamp(), "p": 695.4},
            ]
        },
        stored.timestamp(),
        stored.timestamp(),
        now.timestamp() + 86400,
    )
    replay_hist = await market_provider_cache._resolve_closed_shared_quote_fallback(
        MarketDataRequest("quotes", ("SPY",)),
        key="quotes:public:batch:test2",
        moment=now.astimezone(timezone.utc),
        store=store_hist,
    )
    assert replay_hist is not None
    assert replay_hist.value["SPY"]["price"] == pytest.approx(695.40)
    assert replay_hist.value["SPY"]["source"] == "cached_last_close_history"


@pytest.mark.asyncio
async def test_receipt_after_model_preserves_live_portfolio_across_blocked_tool_call_and_injects_optimizer_digest() -> (
    None
):
    from types import SimpleNamespace

    from google.genai import types as genai_types

    from hushh_mcp.one_adk.finance_domain_toolset import run_portfolio_optimizer
    from hushh_mcp.one_adk.portfolio_context_contract import (
        PORTFOLIO_CONTEXT_TOOL,
        STATE_PORTFOLIO_CONTEXT_ENABLED,
    )
    from hushh_mcp.one_adk.receipt_client_tools import (
        STATE_RECEIPT_RESULT,
        receipt_after_model,
        receipt_before_model,
    )
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret, store_request_secret

    # 1) Cold optimizer refuses without telling the model to call run_portfolio_optimizer again.
    cold_ctx = SimpleNamespace(
        user_id="owner_opt",
        state={
            "hussh:user_id": "owner_opt",
            STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
        },
    )
    cold_res = await run_portfolio_optimizer(cold_ctx)
    assert cold_res["status"] == "needs_portfolio_context"
    assert cold_res["next_tool"] == "read_portfolio_context"
    assert "do not call run_portfolio_optimizer" in cold_res["message"].lower()

    # 2) receipt_before_model injects live optimizer analytics (JNJ -$1,452, XOM -$623, -$2,075 pool).
    positions = [
        {
            "ticker": "VOO",
            "name": "VANGUARD S&P 500 ETF",
            "market_value": 72052.50,
            "unrealized_gain_loss": 8500.0,
            "unrealized_gain_loss_pct": 13.4,
        },
        {
            "ticker": "JNJ",
            "name": "JOHNSON & JOHNSON",
            "market_value": 18288.00,
            "unrealized_gain_loss": -1452.0,
            "unrealized_gain_loss_pct": -7.36,
        },
        {
            "ticker": "XOM",
            "name": "EXXON MOBIL CORP",
            "market_value": 16359.00,
            "unrealized_gain_loss": -623.0,
            "unrealized_gain_loss_pct": -3.67,
        },
    ]
    secret_ref = store_request_secret(
        json.dumps(
            {
                "owner": "owner_opt",
                "conversation": "thread_opt",
                "results": [
                    {
                        "call_id": "call-opt-1",
                        "operation": PORTFOLIO_CONTEXT_TOOL,
                        "result": {
                            "status": "ok",
                            "as_of": "2026-11-30",
                            "currency": "USD",
                            "total_value": 410018.75,
                            "cash_value": 18450.25,
                            "holdings": {"positions": positions},
                        },
                    }
                ],
            }
        ),
        ttl_seconds=60,
    )
    ctx = SimpleNamespace(
        invocation_id="inv_opt",
        state={
            "hussh:user_id": "owner_opt",
            "hussh:conversation_id": "thread_opt",
            STATE_RECEIPT_RESULT: secret_ref,
        },
    )
    req = SimpleNamespace(contents=[], config=genai_types.GenerateContentConfig())
    receipt_before_model(ctx, req)
    injected = req.contents[-1].parts[0].text
    assert "Live portfolio optimizer analytics" in injected
    assert "410018.75" in injected
    assert "-2075.0" in injected
    assert "-1452.0" in injected

    # 3) If a stray function_call is returned, receipt_after_model preserves STATE_RECEIPT_RESULT
    #    so the retry model step still receives the live portfolio instead of hallucinating.
    stray_call_resp = SimpleNamespace(
        partial=False,
        content=genai_types.Content(
            role="model",
            parts=[genai_types.Part.from_function_call(name="run_portfolio_optimizer", args={})],
        ),
    )
    receipt_after_model(ctx, stray_call_resp)
    assert ctx.state[STATE_RECEIPT_RESULT] == secret_ref
    assert resolve_request_secret(secret_ref)

    # 4) Once the final text response arrives without function calls, the secret is consumed cleanly.
    final_text_resp = SimpleNamespace(
        partial=False,
        content=genai_types.Content(
            role="model",
            parts=[genai_types.Part.from_text(text="Harvest JNJ (-$1,452) and XOM (-$623).")],
        ),
    )
    receipt_after_model(ctx, final_text_resp)
    assert ctx.state[STATE_RECEIPT_RESULT] == ""
    assert not resolve_request_secret(secret_ref)


@pytest.mark.asyncio
async def test_native_plaid_timeout_and_plaid_before_model_guide_saved_brokerage_cash_fallback() -> (
    None
):
    import asyncio
    from types import SimpleNamespace

    from google.genai import types as genai_types

    from hushh_mcp.one_adk.native_plaid_context import NativePlaidContext
    from hushh_mcp.one_adk.plaid_connector_tools import STATE_PLAID_RESULT, plaid_before_model

    plaid_ctx = NativePlaidContext("owner_p", "thread_p", "run_p", b"binding")
    fut: asyncio.Future[dict] = asyncio.get_running_loop().create_future()
    fut.set_result({"status": "unavailable", "code": "timeout"})
    plaid_ctx._futures_by_call["call-p1"] = ("read_plaid_mirror", {"mirror": "accounts"}, fut)
    tool_ctx = SimpleNamespace(
        user_id="owner_p",
        function_call_id="call-p1",
        state={},
    )
    res = await plaid_ctx._await_call("read_plaid_mirror", {"mirror": "accounts"}, tool_ctx)
    assert res["status"] == "unavailable"
    assert res["connected"] is False
    assert res["next_tool"] == "read_portfolio_context"
    assert "read_portfolio_context" in res["note"]

    cb_ctx = SimpleNamespace(
        state={
            "hussh:user_id": "owner_p",
            "hussh:conversation_id": "thread_p",
            STATE_PLAID_RESULT: tool_ctx.state[STATE_PLAID_RESULT],
        }
    )
    req = SimpleNamespace(contents=[], config=genai_types.GenerateContentConfig())
    plaid_before_model(cb_ctx, req)
    injected = req.contents[-1].parts[0].text
    assert "read_portfolio_context" in injected
    assert "saved brokerage statement cash" in injected
    plaid_ctx.finish()
