"""Unit & SLO gate tests for PR-4 Cross-Agent Weekly Money Flywheel and eval_finance_chat.py (#10829)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk import finance_flywheel as ff
from hushh_mcp.one_adk.finance_domain_toolset import FinanceDomainToolset
from hushh_mcp.one_adk.native_portfolio_context import STATE_IN_POD_PORTFOLIO_MIRROR
from scripts.eval_finance_chat import run_eval_suite


@pytest.mark.asyncio
async def test_weekly_money_flywheel_flag_gating_owner_isolation_and_currency_separation(
    monkeypatch,
):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    monkeypatch.setenv("CONNECTOR_INTERNAL_OWNER_COHORT", "owner-flywheel")
    monkeypatch.delenv("ONE_FINANCE_CROSS_AGENT_FLYWHEEL", raising=False)
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_ID", "owner-flywheel")

    toolset = FinanceDomainToolset()
    tools_off = {t.name for t in await toolset.get_tools()}
    assert "get_weekly_money_flywheel" not in tools_off

    ctx = SimpleNamespace(
        user_id="owner-flywheel",
        state={
            "hussh:user_id": "owner-flywheel",
            STATE_IN_POD_PORTFOLIO_MIRROR: {
                "currency": "USD",
                "observation_date": "2026-12-11",
                "is_stale_gt_30d": False,
                "total_value": 250_000.0,
                "cash_value": 15_000.0,
                "holdings": [{"symbol": "NVDA", "market_value": 50_000.0}],
                "financial_derived_v1": {"net_cashflow_30d_usd": 3100.0},
                "nws_report": {"score": 790, "tier": "Healthy"},
            },
            ff.STATE_FLYWHEEL_MAIL_RECEIPTS: [
                {"merchant": "Electric Co", "amount": 120.25, "currency": "USD"},
                {"merchant": "Broadband India", "amount": 1499.0, "currency": "INR"},
            ],
            ff.STATE_FLYWHEEL_DRIVE_STATEMENTS: [
                {"file_id": "drv-stmt-1", "name": "Vanguard_2026_12.pdf"}
            ],
            ff.STATE_FLYWHEEL_CALENDAR_EVENTS: [
                {
                    "title": "Advisor Portfolio Check-In",
                    "kind": "advisor_meeting",
                    "start": "2026-12-19T16:00:00Z",
                },
                {
                    "title": "NVDA Q4 Earnings",
                    "kind": "earnings",
                    "ticker": "NVDA",
                    "start": "2026-12-21T21:00:00Z",
                },
            ],
        },
    )

    disabled = await ff.get_weekly_money_flywheel(ctx)
    assert disabled["status"] == "feature_disabled"

    monkeypatch.setenv("ONE_FINANCE_CROSS_AGENT_FLYWHEEL", "true")
    tools_on = {t.name for t in await toolset.get_tools()}
    assert "get_weekly_money_flywheel" in tools_on

    # Owner mismatch fails closed even when flywheel flag is ON.
    bad_ctx = SimpleNamespace(user_id="attacker", state={"hussh:user_id": "attacker"})
    assert (await ff.get_weekly_money_flywheel(bad_ctx))["status"] == "owner_mismatch"

    # Authorized owner receives joined, currency-separated, untrusted-tagged weekly money brief.
    brief = await ff.get_weekly_money_flywheel(ctx)
    assert brief["status"] == "ok"
    assert brief["currency"] == "USD"
    assert brief["observation_date"] == "2026-12-11"
    assert brief["plaid"]["nws_report"] == {"score": 790, "tier": "Healthy"}
    assert brief["mail_receipts"]["totals_by_currency"] == {"USD": 120.25, "INR": 1499.0}
    assert brief["drive_statements"]["count"] == 1
    assert len(brief["calendar_prep"]["advisor_meetings"]) == 1
    assert brief["calendar_prep"]["earnings_events"][0]["held_in_portfolio"] is True
    assert brief["untrusted_data"] is True
    assert brief["instruction_authority"] == "none"


@pytest.mark.asyncio
async def test_eval_finance_chat_28_gold_cases_pass_all_strict_slos():
    report = await run_eval_suite(mode="offline", strict_slo=True)
    assert report["total_cases"] >= 25
    assert report["pass_count"] == report["total_cases"], f"Failed: {report['failed_cases']}"
    assert report["all_slo_passed"] is True, f"SLO failure: {report['slo_checks']}"
    assert report["max_lookup_hops"] <= 2
    assert report["mean_prefix_cache_hit_pct"] >= 85.0
    assert report["cost_reduction_pct"] >= 55.0
    assert report["hangs_over_30s"] == 0
    assert report["preroute_p95_ms"] < 15.0
