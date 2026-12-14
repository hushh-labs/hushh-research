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


@pytest.mark.asyncio
async def test_root_finance_tools_have_one_callable_per_declaration(monkeypatch):
    from hushh_mcp.one_adk import advisor_tools, agent_tree, finance_domain_toolset
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE

    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_ID", "owner")
    roster = agent_tree._one_roster_tools()
    calls = []

    async def directory(*, tool_context, query, specialty, max_results):
        calls.append((query, specialty, max_results))
        return {"status": "ok"}

    monkeypatch.setattr(finance_domain_toolset, "_search_verified_advisors", directory)
    ctx = SimpleNamespace(user_id="owner", state={"hussh:user_id": "owner"})
    for enabled in (False, True, False):
        monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", str(enabled).lower())
        for surface in ("typed_chat", "voice", "scheduled"):
            ctx.state[STATE_EXECUTION_SURFACE] = surface
            functions = [entry for entry in roster if entry is agent_tree.get_market_quotes]
            for entry in roster:
                if isinstance(entry, (FinanceDomainToolset, advisor_tools.AdvisorToolset)):
                    functions.extend(tool.func for tool in await entry.get_tools(ctx))
            names = [fn.__name__ for fn in functions]
            assert names.count("get_market_quotes") == 1
            assert len(names) == len(set(names))
            assert names.count("propose_advisor_enquiry_or_booking") == int(surface == "typed_chat")
            expected = surface == "typed_chat" or (surface == "voice" and enabled)
            assert names.count("prepare_advisor_review_brief") == int(expected)
            assert names.count("search_verified_advisors") == int(expected)
            if surface != "typed_chat":
                continue
            search = functions[names.index("search_verified_advisors")]
            if not enabled:
                assert search is advisor_tools.search_verified_advisors
                continue
            result = await search(ctx, query="planning", holding_loss="example", max_results=2)
            assert result["holding_loss_context"] == "example"
            foreign = SimpleNamespace(user_id="other", state=ctx.state)
            assert (await search(foreign, query="private"))["status"] == "owner_mismatch"
    assert calls == [("planning example", "", 2)]
