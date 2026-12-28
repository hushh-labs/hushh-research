import { describe, expect, it, vi } from "vitest";

import { agentActivityIconForTool } from "@/components/agent/agent-turn-stream-panel";
import { extractStructuredChatExport } from "@/components/agent/workspace/chat-list-export-bar";
import { getCompanyLogoUrl } from "@/components/finance/shared/symbol-avatar";
import { formatAdvisorRatingState } from "@/lib/advisor-review/persona-ranking";
import { compactRedundantA2uiProse, humanizeA2uiCopy } from "@/lib/a2ui/humanize-a2ui";
import { dispatchA2uiSurfaceIntent } from "@/lib/a2ui/intent-registry";
import type { A2uiSurface } from "@/lib/a2ui/surface-store";
import { localCompanyMark } from "@/lib/finance/company-mark";
import { classifyConcentration } from "@/lib/finance/portfolio-performance";
import {
  classifyDebateHoldingBucket,
  extractDebatePortfolioContext,
  inferRiskProfileFromPortfolioContext,
} from "@/lib/finance/prepare-stock-debate";
import { resolveEquitySector } from "@/lib/finance/sector-classification";

describe("UAT 23-bug Finance & One Chat regression sweep", () => {
  it("BUG-06: serves crisp AAPL SVG, skips OTC 5-letter foreign tickers, and routes MET logo", () => {
    expect(localCompanyMark("AAPL")).toBe("/logos/apple.svg");
    expect(getCompanyLogoUrl({ symbol: "APXCF" })).toBeNull();
    expect(getCompanyLogoUrl({ symbol: "ACMIF" })).toBeNull();
    expect(getCompanyLogoUrl({ symbol: "MET" })).toBe("/api/market/logo/MET.png");
  });

  it("BUG-09: classifies portfolio concentration consistently across all screens", () => {
    expect(classifyConcentration(29.8).badgeLabel).toBe("Concentrated");
    expect(classifyConcentration(25.0).badgeLabel).toBe("Concentrated");
    expect(classifyConcentration(18.4).badgeLabel).toBe("Moderately concentrated");
    expect(classifyConcentration(12.0).badgeLabel).toBe("Moderately concentrated");
    expect(classifyConcentration(11.9).badgeLabel).toBe("Diversified");
  });

  it("BUG-10: never fabricates SEC/FINRA verification when an advisor has 0 client reviews and no regulator", () => {
    expect(formatAdvisorRatingState({ rating: null, reviewCount: 0 }, false)).toBe(
      "No client reviews yet",
    );
    expect(formatAdvisorRatingState({ rating: null, reviewCount: 0 }, true)).toBe(
      "IAPD record only",
    );
    expect(formatAdvisorRatingState({ rating: 4.8, reviewCount: 9 }, false)).toBe(
      "★ 4.8 (9 reviews)",
    );
  });

  it("BUG-11: excludes CASH / MMF rows from equity Financials misclassification", () => {
    expect(resolveEquitySector("CASH", "U S Dollar", null)).toBeNull();
    expect(resolveEquitySector("SPAXX", "Fidelity Government Money Market", null)).toBeNull();
    expect(resolveEquitySector("QACDS", "Cash Sweep", null)).toBeNull();
  });

  it("BUG-12 & BUG-21: connector_status never strips numbered portfolio prose and humanizer scrubs jargon", () => {
    const connectorSurface: A2uiSurface = {
      surfaceId: "conn_plaid_1",
      catalogId: "one.a2ui.v1",
      rootId: "root",
      components: new Map([
        [
          "root",
          {
            id: "root",
            component: "SurfaceCard",
            title: "Connect Bank & Investments to continue",
            children: [],
          },
        ],
      ]),
      dataModel: { surfaceKind: "connector_status", provider: "plaid" },
    };
    const answer = [
      "Here are the 3 best first steps for your portfolio:",
      "",
      "1. Trim AAPL slightly to keep single-stock risk balanced.",
      "2. Build your cash reserve above 5%.",
      "3. Review Drawdown control and look-through tech with a fiduciary advisor.",
    ].join("\n");

    const compacted = compactRedundantA2uiProse(
      answer,
      new Map([[connectorSurface.surfaceId, connectorSurface]]),
    );
    expect(compacted).toContain("1. Trim AAPL slightly");
    expect(compacted).toContain("2. Build your cash reserve above 5%.");
    expect(compacted).toContain("3. Review Downside protection and total tech (with ETFs)");
    expect(humanizeA2uiCopy("Drawdown control · 66% look-through tech")).toBe(
      "Downside protection · 66% total tech (with ETFs)",
    );
  });

  it("BUG-15: finance.set_price_alert intent emits a clean alert follow-up prompt", async () => {
    const onFollowUpPrompt = vi.fn();
    const res = await dispatchA2uiSurfaceIntent({
      intent: "finance.set_price_alert:nvda:181.30",
      surfaceId: "stock_nvda_1",
      onFollowUpPrompt,
    });
    expect(res.handled).toBe(true);
    expect(onFollowUpPrompt).toHaveBeenCalledWith(
      "Set a daily price alert to notify me if NVDA drops to $181.30.",
    );
  });

  it("BUG-16: maps active Finance, Market, and Advisor tools to the finance icon", () => {
    for (const tool of [
      "read_portfolio_context",
      "run_portfolio_optimizer",
      "get_market_quotes",
      "get_cached_stock_verdict",
      "search_verified_advisors",
      "prepare_advisor_review_brief",
      "read_plaid_financial_posture",
    ]) {
      expect(agentActivityIconForTool(tool)).toBe("finance");
    }
  });

  it("BUG-23a: export title ignores headings below a table and combines multi-section comparison titles", () => {
    const tableWithTrailingHeading = [
      "## Portfolio Holdings",
      "",
      "| Ticker | Value | Weight |",
      "| --- | ---: | ---: |",
      "| AAPL | $100,000 | 25% |",
      "| NVDA | $120,000 | 30% |",
      "| MSFT | $80,000 | 20% |",
      "",
      "### Why this fits your goals",
      "Diversify over time.",
    ].join("\n");
    const tableExport = extractStructuredChatExport(tableWithTrailingHeading, { fileRequested: true });
    expect(tableExport?.title).toBe("Portfolio Holdings");

    const multiSectionList = [
      "### Apple (AAPL)",
      "- Price: $248.10",
      "- Cash flow: Strong",
      "- Risk: Concentration",
      "",
      "### NVIDIA (NVDA)",
      "- Price: $188.63",
      "- Growth: AI data centers",
      "- Risk: Valuation swings",
    ].join("\n");
    expect(extractStructuredChatExport(multiSectionList)).toBeNull();
    const listExport = extractStructuredChatExport(multiSectionList, { fileRequested: true });
    expect(listExport?.title).toBe("Apple (AAPL) & NVIDIA (NVDA)");
  });

  it("Review hardening: respects asset class (80% bonds != aggressive) and full weights across 200 holdings", () => {
    const bondHeavy = extractDebatePortfolioContext("owner-bonds", {
      total_value: 100_000,
      cash_balance: 0,
      holdings: [
        { symbol: "BND", name: "Vanguard Total Bond Market ETF", market_value: 80_000, asset_type: "fixed_income" },
        { symbol: "VTI", name: "Vanguard Total Stock Market ETF", market_value: 20_000, asset_type: "equity" },
      ],
    });
    expect(bondHeavy).not.toBeNull();
    expect(inferRiskProfileFromPortfolioContext(bondHeavy!)).toBe("conservative");

    const twoHundredEquities = extractDebatePortfolioContext("owner-200", {
      total_value: 200_000,
      cash_balance: 0,
      holdings: Array.from({ length: 200 }, (_, i) => ({
        symbol: `EQ${i + 1}`,
        name: `Equity ${i + 1}`,
        market_value: 1_000,
        asset_type: "equity",
      })),
    });
    expect(twoHundredEquities).not.toBeNull();
    expect((twoHundredEquities!.holdings as unknown[]).length).toBe(64);
    const snap = (twoHundredEquities!.debate_context as Record<string, Record<string, unknown>>).portfolio_snapshot;
    expect(snap?.equity_allocation_pct).toBe(100);
    expect(inferRiskProfileFromPortfolioContext(twoHundredEquities!)).toBe("aggressive");

    // Crypto and unclassified unknown holdings must not be promoted into equities.
    expect(classifyDebateHoldingBucket({ symbol: "BTC", name: "Bitcoin" })).toBe("other");
    expect(classifyDebateHoldingBucket({ symbol: "MYSTERY", name: "Unclassified Asset" })).toBe("other");
    expect(classifyDebateHoldingBucket({ symbol: "AAPL", name: "Apple Inc.", asset_type: "equity" })).toBe("equity");

    // Kushal review #4: "Goldman" must never match real-asset "gold", while true gold funds do.
    expect(
      classifyDebateHoldingBucket({ symbol: "GS", name: "Goldman Sachs Group Inc", sector: "Financials" }),
    ).toBe("equity");
    expect(
      classifyDebateHoldingBucket({ symbol: "GS", name: "Goldman Sachs Group Inc" }),
    ).toBe("equity");
    expect(
      classifyDebateHoldingBucket({
        symbol: "GSLC",
        name: "Goldman Sachs ActiveBeta U.S. Large Cap Equity ETF",
        asset_type: "etf",
      }),
    ).toBe("equity");
    expect(
      classifyDebateHoldingBucket({
        symbol: "AAAU",
        name: "Goldman Sachs Physical Gold ETF",
        asset_type: "etf",
      }),
    ).toBe("real_asset");
    expect(
      classifyDebateHoldingBucket({ symbol: "GLD", name: "SPDR Gold Shares", asset_type: "etf" }),
    ).toBe("real_asset");

    // Kushal review #4: holdings typed "mutual fund" / "mutual_fund" with no other evidence
    // must classify cleanly rather than falling through to "other", while bond/cash/REIT mutual
    // funds retain their explicit non-equity buckets.
    expect(
      classifyDebateHoldingBucket({ symbol: "VFIAX", asset_type: "mutual fund" }),
    ).toBe("equity");
    expect(
      classifyDebateHoldingBucket({ symbol: "FXAIX", asset_type: "mutual_fund" }),
    ).toBe("equity");
    expect(
      classifyDebateHoldingBucket({
        symbol: "MIPTX",
        name: "Matthews Pacific Tiger Fund Insti Class",
        asset_type: "mutual fund",
        symbol_kind: "plaid_brokerage_symbol",
      }),
    ).toBe("equity");
    expect(
      classifyDebateHoldingBucket({
        symbol: "DBLFX",
        name: "DoubleLine Core Fixed Income Fund I",
        asset_type: "mutual fund",
      }),
    ).toBe("fixed_income");
    expect(
      classifyDebateHoldingBucket({
        symbol: "VMFXX",
        name: "Vanguard Federal Money Market",
        asset_type: "mutual fund",
      }),
    ).toBe("cash_equivalent");
    expect(
      classifyDebateHoldingBucket({
        symbol: "VGSLX",
        name: "Vanguard Real Estate Index Fund",
        asset_type: "mutual fund",
      }),
    ).toBe("real_asset");
    const cryptoAndUnknown = extractDebatePortfolioContext("owner-crypto", {
      total_value: 100_000,
      cash_balance: 0,
      holdings: [
        { symbol: "BTC", name: "Bitcoin", market_value: 60_000 },
        { symbol: "UNKN", name: "Private Note", market_value: 40_000 },
      ],
    });
    expect(cryptoAndUnknown).not.toBeNull();
    const cryptoSnap = (cryptoAndUnknown!.debate_context as Record<string, Record<string, unknown>>).portfolio_snapshot;
    expect(cryptoSnap?.equity_allocation_pct).toBe(0);
    expect(inferRiskProfileFromPortfolioContext(cryptoAndUnknown!)).toBe("conservative");
  });

  it("Review hardening: finance.set_price_alert preserves non-USD currencies (GBP, EUR, INR)", async () => {
    const onFollowUpPrompt = vi.fn();
    const gbpSurface: A2uiSurface = {
      surfaceId: "stock_azn_1",
      catalogId: "one.a2ui.v1",
      rootId: "root",
      components: new Map(),
      dataModel: { currency: "GBP" },
    };
    await dispatchA2uiSurfaceIntent({
      intent: "finance.set_price_alert:AZN.L:112.40",
      surfaceId: gbpSurface.surfaceId,
      surface: gbpSurface,
      onFollowUpPrompt,
    });
    expect(onFollowUpPrompt).toHaveBeenLastCalledWith(
      "Set a daily price alert to notify me if AZN.L drops to £112.40.",
    );

    const eurSurface: A2uiSurface = { ...gbpSurface, surfaceId: "stock_asml_1", dataModel: { currency: "EUR" } };
    await dispatchA2uiSurfaceIntent({
      intent: "finance.set_price_alert:ASML.AS:725.00",
      surfaceId: eurSurface.surfaceId,
      surface: eurSurface,
      onFollowUpPrompt,
    });
    expect(onFollowUpPrompt).toHaveBeenLastCalledWith(
      "Set a daily price alert to notify me if ASML.AS drops to €725.00.",
    );

    const inrSurface: A2uiSurface = { ...gbpSurface, surfaceId: "stock_rel_1", dataModel: { currency: "INR" } };
    await dispatchA2uiSurfaceIntent({
      intent: "finance.set_price_alert:RELIANCE.NS:1300.50",
      surfaceId: inrSurface.surfaceId,
      surface: inrSurface,
      onFollowUpPrompt,
    });
    expect(onFollowUpPrompt).toHaveBeenLastCalledWith(
      "Set a daily price alert to notify me if RELIANCE.NS drops to ₹1,300.50.",
    );
  });

  it("Dev QA polish (BUG-01): infers conservative/Careful persona for 55%+ cash+bonds portfolio matching Portfolio UI", () => {
    const cautiousPlaidContext = extractDebatePortfolioContext("owner-dev-careful", {
      total_value: 24_076.81,
      cash_balance: 12_345.68,
      holdings: [
        { symbol: "SBSI", name: "Southside Bancshares Inc.", market_value: 6_027.9, asset_type: "equity" },
        { symbol: "AAPL", name: "Apple Inc.", market_value: 4_624.31, asset_type: "equity" },
        { symbol: "TBILL", name: "U S Treasury Bill", market_value: 1_078.92, asset_type: "fixed_income" },
        { symbol: "CASH", name: "U S Dollar", market_value: 12_345.68, asset_type: "cash", is_cash_equivalent: true },
      ],
    });
    expect(cautiousPlaidContext).not.toBeNull();
    // 44.2% equities + 55.8% cash & fixed income -> matches Portfolio UI's Careful (conservative) persona
    expect(inferRiskProfileFromPortfolioContext(cautiousPlaidContext!)).toBe("conservative");
  });

  it("Live UAT Pass A/B polish (BUG-01): 96.41% equity portfolio infers Growth-oriented even with stale schema-default balanced profile", () => {
    const growthStatementContext = extractDebatePortfolioContext("owner-uat-growth", {
      total_value: 513_443.84,
      cash_balance: 18_450.25,
      holdings: [
        { symbol: "VOO", name: "Vanguard S&P 500 ETF", market_value: 103_000, asset_type: "etf" },
        { symbol: "AAPL", name: "Apple Inc.", market_value: 63_860.15, asset_type: "equity" },
        { symbol: "MSFT", name: "Microsoft Corp", market_value: 328_133.44, asset_type: "equity" },
        { symbol: "CASH", name: "Cash & Money Market Sweep", market_value: 18_450.25, asset_type: "cash", is_cash_equivalent: true },
      ],
    });
    expect(growthStatementContext).not.toBeNull();
    expect(inferRiskProfileFromPortfolioContext(growthStatementContext!)).toBe("aggressive");
  });
});
