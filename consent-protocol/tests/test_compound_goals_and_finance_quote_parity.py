# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for compound Goals target_date grounding and Finance quote/table parity."""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.tools import FunctionTool

from hushh_mcp.one_adk import (
    agent_tree,
    finance_live_valuation,
    finance_market_tools,
    pod_chat_memory,
)
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.goal_plan_proposal import review_saved_goal_workspace
from hushh_mcp.one_adk.pod_chat_memory import (
    PodChatMemory,
    PodSingleMemoryChat,
    _hydrate_pod_goals_grounding,
)
from hushh_mcp.one_adk.receipt_client_tools import STATE_RECEIPT_RESULT, receipt_before_model
from hushh_mcp.one_adk.request_secrets import store_request_secret
from hushh_mcp.one_adk.state_keys import STATE_GOALS_GROUNDING
from hushh_mcp.services import pod_goals_projection as goals_store
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND

REPO_ROOT = Path(__file__).resolve().parents[1]
GOALS_SKILL = REPO_ROOT / "hushh_mcp/agents/one/skills/goals-and-schedules/SKILL.md"
FINANCE_SKILL = REPO_ROOT / "hushh_mcp/agents/one/skills/finance-and-wallet/SKILL.md"
FINANCE_YAML = REPO_ROOT / "hushh_mcp/agents/finance/agent.yaml"


# ---------------------------------------------------------------------------
# Target 1: Compound ask exposes projected goal target_date & prevents false "no target date"
# ---------------------------------------------------------------------------


def test_format_pod_goals_grounding_exposes_saved_target_date_and_explicit_none() -> None:
    plan = goals_store.validate_goals_plan_payload(
        {
            "goals": [
                {
                    "id": "goal-1",
                    "title": "Finish marathon prep",
                    "outcome": "Run 42km under 4 hours",
                    "status": "active",
                    "target_date": "2026-12-20",
                    "task_ids": ["task-1"],
                    "revision": 1,
                },
                {
                    "id": "goal-2",
                    "title": "Read more fiction",
                    "status": "active",
                    "target_date": None,
                    "revision": 1,
                },
            ],
            "tasks": [
                {"id": "task-1", "title": "Long run 18km", "status": "pending", "revision": 1}
            ],
        }
    )
    rendered = goals_store.format_pod_goals_grounding(plan)
    assert rendered is not None
    assert "target_date=2026-12-20" in rendered
    assert "Finish marathon prep" in rendered
    assert "target_date=none" in rendered
    assert "Read more fiction" in rendered


@pytest.mark.asyncio
async def test_foreground_pod_chat_hydrates_projected_goals_target_date_even_under_lockdown(
    tmp_path: Path,
) -> None:
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"K" * 32, owner_id="pod_goals_1")
    # Background prep disabled / lockdown enabled still allows foreground owner turns to read goals.
    await log.append(
        POD_CONFIG_RECORD_KIND,
        {"hushh_id": "pod_goals_1", "config": {"session_only_lockdown": True}},
    )
    await goals_store.write_pod_goals_projection(
        log,
        hushh_id="pod_goals_1",
        owner_user_id="owner_1",
        payload={
            "goals": [
                {
                    "id": "goal-dec",
                    "title": "Ship One Q4 Launch",
                    "outcome": "Complete rollout",
                    "status": "active",
                    "target_date": "2026-12-20",
                    "revision": 1,
                }
            ]
        },
    )

    class _FakeSessions:
        async def get_session(self, **_kwargs):
            return None

    context = SimpleNamespace(
        owner="owner_1",
        hushh_id="pod_goals_1",
        log=log,
        sessions=_FakeSessions(),
        require_access=AsyncMock(return_value=None),
    )

    # 1. Single-memory foreground turn
    single_turn = SimpleNamespace(thread_id="thread-1", state={})
    single_mem = PodSingleMemoryChat(context, provider="vertex")
    await single_mem.prepare_turn(single_turn)
    assert "target_date=2026-12-20" in single_turn.state[STATE_GOALS_GROUNDING]
    assert "Ship One Q4 Launch" in single_turn.state[STATE_GOALS_GROUNDING]

    # 2. Classic/Wiki PodChatMemory foreground turn
    classic_turn = SimpleNamespace(thread_id="thread-2", state={})
    classic_mem = PodChatMemory(context, service=None, wiki_library=None)
    await classic_mem.prepare(classic_turn, model=None, provider="vertex", model_id="gemini")
    assert "target_date=2026-12-20" in classic_turn.state[STATE_GOALS_GROUNDING]
    assert "Ship One Q4 Launch" in classic_turn.state[STATE_GOALS_GROUNDING]


def test_prompt_kernel_places_goals_grounding_in_volatile_layer_preserving_prefix_cache() -> None:
    base_state = {
        STATE_EXECUTION_SURFACE: "typed_chat",
        agent_tree.STATE_USER_ID: "owner-1",
        agent_tree.STATE_TIMEZONE: "America/Los_Angeles",
        "temp:hussh:turn_started_at": 1_800_000_000,
    }
    with_goals_state = {
        **base_state,
        STATE_GOALS_GROUNDING: (
            "owner_goals_and_tasks_plan:\n"
            "- Goal (status=active, target_date=2026-12-20): Ship One Q4 Launch"
        ),
    }

    blocks_without = agent_tree.build_one_instruction_blocks(
        SimpleNamespace(state=base_state), split_clock=True
    )
    blocks_with = agent_tree.build_one_instruction_blocks(
        SimpleNamespace(state=with_goals_state), split_clock=True
    )

    # Layer 1 and Layer 2 remain byte-identical for Vertex prefix caching.
    assert blocks_without.stable == blocks_with.stable
    assert blocks_without.context == blocks_with.context
    # Layer 3 volatile tail exposes the saved goal and target date for compound turns.
    assert "SAVED GOALS AND TASKS WORKSPACE" in blocks_with.volatile
    assert "target_date=2026-12-20" in blocks_with.volatile
    assert "compound requests" in blocks_with.volatile
    assert "target_date=none" in blocks_with.volatile
    assert "\u2014" not in blocks_with.instruction
    assert "\u2013" not in blocks_with.instruction


def test_saved_goal_workspace_contract_forbids_fabricating_no_target_date() -> None:
    decl = FunctionTool(review_saved_goal_workspace)._get_declaration().description
    assert "SAVED GOALS AND TASKS WORKSPACE" in decl
    assert "workspace_requested" in decl
    assert "no target date saved" in decl

    skill_text = GOALS_SKILL.read_text(encoding="utf-8")
    assert "SAVED GOALS AND TASKS WORKSPACE" in skill_text
    assert "target_date=none" in skill_text
    assert "no target date saved" in skill_text

    # Tool return shape remains unchanged for the client review card.
    ctx = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})
    result = review_saved_goal_workspace("goal", "view", "Launch", tool_context=ctx)
    assert result == {
        "status": "workspace_requested",
        "type": "goals.workspace",
        "workspace": {"target": "goal", "intent": "view", "query": "Launch"},
    }


# ---------------------------------------------------------------------------
# Target 2: Stale / closed-market stock quote staleness & session disclosure
# ---------------------------------------------------------------------------


def test_quote_row_flags_prior_day_closed_market_quote_as_stale_with_disclosure() -> None:
    # Exact 22 Dec scenario: prior-day 20:04 UTC quote queried at 08:37 UTC next morning
    # even when upstream provider hardcoded is_stale=False and omitted market_state.
    queried_at = datetime(2026, 12, 22, 8, 37, 0, tzinfo=UTC)
    row = finance_market_tools._quote_row(
        "SPY",
        {
            "company_name": "SPDR S&P 500 ETF Trust",
            "price": 675.37,
            "change_percent": 0.42,
            "source": "Finnhub",
            "quoted_at": "2026-12-21T20:04:00+00:00",
            "is_stale": False,
        },
        now=queried_at,
    )
    assert row is not None
    assert row["is_stale"] is True
    assert row["market_state"] == "closed"
    assert "Prior market close / delayed quote" in row["session_disclosure"]
    assert "2026-12-21 20:04 UTC" in row["session_disclosure"]
    assert "US regular market is currently closed" in row["session_disclosure"]
    assert row["freshness_note"] == row["session_disclosure"]


def test_quote_row_flags_stale_quote_over_30_min_during_regular_hours() -> None:
    # 10:45 AM ET (15:45 UTC) on Tuesday 2026-12-22, quote from 10:00 AM ET (45 min old).
    queried_at = datetime(2026, 12, 22, 15, 45, 0, tzinfo=UTC)
    row = finance_market_tools._quote_row(
        "NVDA",
        {
            "company_name": "NVIDIA Corporation",
            "price": 138.25,
            "source": "Finnhub",
            "quoted_at": "2026-12-22T15:00:00Z",
            "market_state": "regular",
            "is_stale": False,
        },
        now=queried_at,
    )
    assert row is not None
    assert row["is_stale"] is True
    assert row["market_state"] == "regular"
    assert "over 30 minutes old" in row["session_disclosure"]
    assert "never as a live price right now" in row["session_disclosure"]


def test_quote_row_stays_fresh_during_regular_hours_within_30_min() -> None:
    queried_at = datetime(2026, 12, 22, 15, 10, 0, tzinfo=UTC)
    row = finance_market_tools._quote_row(
        "NVDA",
        {
            "company_name": "NVIDIA Corporation",
            "price": 138.25,
            "source": "Finnhub",
            "quoted_at": "2026-12-22T15:05:00Z",
            "market_state": "regular",
            "is_stale": False,
        },
        now=queried_at,
    )
    assert row is not None
    assert row["is_stale"] is False
    assert row["market_state"] == "regular"
    assert "session_disclosure" not in row
    assert "freshness_note" not in row


def test_quote_row_discloses_closed_and_extended_sessions_even_when_recent() -> None:
    # Fresh closing print 5 minutes after close: not stale by age, still non-regular session.
    closed_row = finance_market_tools._quote_row(
        "AAPL",
        {
            "price": 230.10,
            "source": "Finnhub",
            "quoted_at": "2026-12-21T21:00:00Z",
            "market_state": "closed",
            "is_stale": False,
        },
        now=datetime(2026, 12, 21, 21, 5, 0, tzinfo=UTC),
    )
    assert closed_row is not None
    assert closed_row["is_stale"] is False
    assert closed_row["market_state"] == "closed"
    assert "Last market close quote" in closed_row["session_disclosure"]
    assert "US regular market is currently closed" in closed_row["session_disclosure"]

    # Pre-market / extended hours quote
    pre_row = finance_market_tools._quote_row(
        "AAPL",
        {
            "price": 231.05,
            "source": "Finnhub",
            "quoted_at": "2026-12-22T12:30:00Z",
            "market_state": "pre",
            "is_stale": False,
        },
        now=datetime(2026, 12, 22, 12, 35, 0, tzinfo=UTC),
    )
    assert pre_row is not None
    assert pre_row["market_state"] == "pre"
    assert "Extended-hours" in pre_row["session_disclosure"]


@pytest.mark.asyncio
async def test_get_market_quotes_propagates_top_level_freshness_note(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        finance_market_tools,
        "fetch_market_data",
        AsyncMock(
            return_value={
                "ticker": "SPY",
                "price": 675.37,
                "change_percent": 0.42,
                "company_name": "SPDR S&P 500 ETF Trust",
                "source": "Finnhub",
                "quoted_at": "2026-01-10T20:04:00+00:00",
                "market_state": "closed",
                "is_stale": False,
            }
        ),
    )
    result = await finance_market_tools.get_market_quotes(["SPY"])
    assert result["status"] == "ok"
    assert result["quotes"][0]["is_stale"] is True
    assert "session_disclosure" in result["quotes"][0]
    assert "freshness_note" in result
    assert "US regular market is currently closed" in result["freshness_note"]


# ---------------------------------------------------------------------------
# Target 3: Exact-cent parity between prose and table (SPY $0.16 drift regression)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_live_valuation_attaches_authoritative_formatted_market_value_and_consistency_rule(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    finance_live_valuation.clear_live_quotes_for_tests()

    async def fake_fetch(symbols: list[str]) -> dict[str, dict]:
        assert symbols == ["SPY"]
        return {
            "SPY": {
                "price": 675.37,
                "currency": "USD",
                "quoted_at": "2026-01-10T20:04:00+00:00",
                "market_state": "closed",
                "is_stale": False,
            }
        }

    monkeypatch.setattr(finance_live_valuation, "_fetch_quote_payload", fake_fetch)
    read = {
        "status": "ok",
        "source": "statement",
        "total_value": 57697.81,
        "holdings": {
            "positions": [
                {
                    "ticker": "SPY",
                    "name": "SPDR S&P 500 ETF Trust",
                    "currency": "USD",
                    "quantity": 85.431408,
                    "market_value": 57697.81,
                    "cost_basis": 48000.0,
                    "unrealized_gain": 9697.81,
                    "unrealized_gain_pct": 20.2,
                },
                {
                    "ticker": "AAPL",
                    "name": "Apple Inc.",
                    "currency": "USD",
                    "quantity": 10.0,
                    "market_value": 2301.00,
                    "price_basis": "live",
                },
            ],
            "total_count": 2,
            "matched_count": 2,
        },
    }

    marked = await finance_live_valuation.mark_portfolio_read_live(read)
    spy, aapl = marked["holdings"]["positions"]
    assert spy["market_value"] == 57697.81
    assert spy["formatted_market_value"] == "$57,697.81"
    assert spy["quote_is_stale"] is True
    assert spy["quote_market_state"] == "closed"
    assert aapl["formatted_market_value"] == "$2,301.00"
    assert (
        "never multiply rounded price by shares"
        in marked["valuation"]["number_consistency_rule"].lower()
    )
    assert marked["valuation"]["quotes_stale"] is True
    assert "US regular market is currently closed" in marked["valuation"]["session_disclosure"]


@pytest.mark.asyncio
async def test_receipt_before_model_and_prompts_enforce_quote_freshness_and_exact_cent_parity() -> (
    None
):
    handoff = store_request_secret(
        json.dumps(
            {
                "owner": "owner-1",
                "conversation": "thread-1",
                "results": [
                    {
                        "operation": "read_portfolio_context",
                        "call_id": "call-1",
                        "result": {
                            "status": "ok",
                            "source": "statement",
                            "currency": "USD",
                            "total_value": 57697.81,
                            "holdings": {
                                "positions": [
                                    {
                                        "ticker": "SPY",
                                        "name": "SPDR S&P 500 ETF Trust",
                                        "currency": "USD",
                                        "quantity": 85.431408,
                                        "market_value": 57697.81,
                                        "formatted_market_value": "$57,697.81",
                                    }
                                ],
                                "total_count": 1,
                                "matched_count": 1,
                            },
                        },
                    }
                ],
            }
        ),
        ttl_seconds=60,
    )
    callback_ctx = SimpleNamespace(
        invocation_id="inv-1",
        state={
            "hussh:user_id": "owner-1",
            "hussh:conversation_id": "thread-1",
            STATE_RECEIPT_RESULT: handoff,
        },
    )
    llm_req = SimpleNamespace(contents=[], config=SimpleNamespace(tool_config=None))
    receipt_before_model(callback_ctx, llm_req)
    injected_text = llm_req.contents[-1].parts[0].text
    assert "formatted_market_value" in injected_text
    assert "exact cent" in injected_text
    assert "never multiply rounded price by shares" in injected_text
    assert "session_disclosure" in injected_text

    # Prompt kernel, Finance skill, Finance agent manifest, and market tool declaration all align.
    quote_decl = FunctionTool(finance_market_tools.get_market_quotes)._get_declaration().description
    assert "is_stale=True" in quote_decl
    assert "right now" in quote_decl

    finance_skill_text = FINANCE_SKILL.read_text(encoding="utf-8")
    assert "formatted_market_value" in finance_skill_text
    assert "exact cent" in finance_skill_text
    assert "current live price" in finance_skill_text

    finance_yaml_text = FINANCE_YAML.read_text(encoding="utf-8")
    assert "formatted market value" in finance_yaml_text
    assert "exact cent" in finance_yaml_text
    assert "current live price" in finance_yaml_text

    blocks = agent_tree.build_one_instruction_blocks(
        SimpleNamespace(
            state={
                STATE_EXECUTION_SURFACE: "typed_chat",
                agent_tree.STATE_USER_ID: "owner-1",
            }
        ),
        split_clock=True,
    )
    assert "formatted_market_value" in blocks.context
    assert "is_stale=true" in blocks.context
    assert "\u2014" not in blocks.instruction
    assert "\u2013" not in blocks.instruction


# ---------------------------------------------------------------------------
# Code-review hardening: currency fallback, mixed-market disclosure, goals timeout
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_live_valuation_uses_account_currency_for_inr_and_omits_when_both_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    finance_live_valuation.clear_live_quotes_for_tests()
    monkeypatch.setattr(finance_live_valuation, "_fetch_quote_payload", AsyncMock(return_value={}))

    inr_read = {
        "status": "ok",
        "source": "statement",
        "currency": "INR",
        "total_value": 250000.0,
        "holdings": {
            "positions": [
                {
                    "ticker": "RELIANCE.NS",
                    "name": "Reliance Industries",
                    "currency": None,
                    "quantity": 100.0,
                    "market_value": 250000.0,
                }
            ],
            "total_count": 1,
            "matched_count": 1,
        },
    }
    marked_inr = await finance_live_valuation.mark_portfolio_read_live(inr_read)
    inr_pos = marked_inr["holdings"]["positions"][0]
    assert inr_pos["formatted_market_value"] == "₹250,000.00"
    assert "$" not in inr_pos["formatted_market_value"]

    unknown_ccy_read = {
        "status": "ok",
        "source": "statement",
        "currency": None,
        "total_value": 250000.0,
        "holdings": {
            "positions": [
                {
                    "ticker": "MYSTERY",
                    "name": "Mystery Asset",
                    "currency": None,
                    "quantity": 100.0,
                    "market_value": 250000.0,
                }
            ],
            "total_count": 1,
            "matched_count": 1,
        },
    }
    marked_unknown = await finance_live_valuation.mark_portfolio_read_live(unknown_ccy_read)
    unknown_pos = marked_unknown["holdings"]["positions"][0]
    assert "formatted_market_value" not in unknown_pos


@pytest.mark.asyncio
async def test_mixed_market_closed_nse_and_open_us_keeps_row_disclosure_without_mislabeled_top_level(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    finance_live_valuation.clear_live_quotes_for_tests()
    recent_open_iso = datetime.now(UTC).isoformat(timespec="seconds")
    mixed_payloads = {
        "RELIANCE.NS": {
            "ticker": "RELIANCE.NS",
            "company_name": "Reliance Industries",
            "price": 2500.0,
            "currency": "INR",
            "source": "Market Data",
            "quoted_at": "2026-01-10T10:00:00+00:00",
            "market_state": "closed",
            "is_stale": False,
        },
        "NVDA": {
            "ticker": "NVDA",
            "company_name": "NVIDIA Corporation",
            "price": 140.0,
            "currency": "USD",
            "source": "Finnhub",
            "quoted_at": recent_open_iso,
            "market_state": "regular",
            "is_stale": False,
        },
    }

    async def fake_fetch_single(symbol: str, *_args, **_kwargs):
        return mixed_payloads[symbol]

    monkeypatch.setattr(finance_market_tools, "fetch_market_data", fake_fetch_single)
    quote_result = await finance_market_tools.get_market_quotes(["RELIANCE.NS", "NVDA"])
    assert quote_result["status"] == "ok"
    by_ticker = {row["ticker"]: row for row in quote_result["quotes"]}
    assert "session_disclosure" in by_ticker["RELIANCE.NS"]
    assert "closed" in by_ticker["RELIANCE.NS"]["session_disclosure"].lower()
    assert "session_disclosure" not in by_ticker["NVDA"]
    assert "freshness_note" not in quote_result

    async def fake_fetch_batch(symbols: list[str]) -> dict[str, dict]:
        return {sym: mixed_payloads[sym] for sym in symbols if sym in mixed_payloads}

    monkeypatch.setattr(finance_live_valuation, "_fetch_quote_payload", fake_fetch_batch)
    portfolio_read = {
        "status": "ok",
        "source": "statement",
        "total_value": 264000.0,
        "holdings": {
            "positions": [
                {
                    "ticker": "RELIANCE.NS",
                    "name": "Reliance Industries",
                    "currency": "INR",
                    "quantity": 100.0,
                    "market_value": 245000.0,
                },
                {
                    "ticker": "NVDA",
                    "name": "NVIDIA Corporation",
                    "currency": "USD",
                    "quantity": 100.0,
                    "market_value": 13500.0,
                },
            ],
            "total_count": 2,
            "matched_count": 2,
        },
    }
    marked = await finance_live_valuation.mark_portfolio_read_live(portfolio_read)
    pos_by_ticker = {p["ticker"]: p for p in marked["holdings"]["positions"]}
    assert pos_by_ticker["RELIANCE.NS"]["formatted_market_value"] == "₹250,000.00"
    assert "session_disclosure" in pos_by_ticker["RELIANCE.NS"]
    assert pos_by_ticker["NVDA"]["formatted_market_value"] == "$14,000.00"
    assert "session_disclosure" not in pos_by_ticker["NVDA"]
    assert "session_disclosure" not in marked["valuation"]


@pytest.mark.asyncio
async def test_hydrate_pod_goals_grounding_times_out_and_logs_class_name_without_pii(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    secret_owner = "owner-pii-secret@example.com"
    secret_hushh_id = "hushh-pii-secret-id"
    context = SimpleNamespace(owner=secret_owner, hushh_id=secret_hushh_id, log=object())

    async def slow_read(*_args, **_kwargs):
        await asyncio.sleep(0.5)
        return None, None

    monkeypatch.setattr(pod_chat_memory, "_GOALS_GROUNDING_TIMEOUT_SECONDS", 0.02)
    monkeypatch.setattr(goals_store, "read_pod_goals_projection", slow_read)

    with caplog.at_level(logging.WARNING, logger=pod_chat_memory.logger.name):
        timed_out = await _hydrate_pod_goals_grounding(context)

    assert timed_out == ""
    assert any("TimeoutError" in rec.message for rec in caplog.records)
    assert all(secret_owner not in rec.message for rec in caplog.records)
    assert all(secret_hushh_id not in rec.message for rec in caplog.records)

    caplog.clear()

    async def failing_read(*_args, **_kwargs):
        raise RuntimeError(f"boom for {secret_owner}")

    monkeypatch.setattr(goals_store, "read_pod_goals_projection", failing_read)
    # The slow read above is still running for its log; this case needs its own.
    context.log = object()

    with caplog.at_level(logging.WARNING, logger=pod_chat_memory.logger.name):
        failed = await _hydrate_pod_goals_grounding(context)

    assert failed == ""
    assert any("RuntimeError" in rec.message for rec in caplog.records)
    assert all(secret_owner not in rec.message for rec in caplog.records)
    assert all(secret_hushh_id not in rec.message for rec in caplog.records)
