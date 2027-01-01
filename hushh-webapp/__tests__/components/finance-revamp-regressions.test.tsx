import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AnalysisSummaryView } from "@/components/finance/views/analysis-summary-view";
import { DecisionCard } from "@/components/finance/views/decision-card";
import { OneMarketMovers } from "@/components/finance/cards/one-market-movers";
import { StockDetailContent } from "@/components/finance/cards/stock-detail-content";
import { PriceHistoryChart } from "@/components/finance/charts/price-history-chart";
import {
  clearPortfolioReviewMemoryCache,
  readSavedPortfolioReview,
  savePortfolioReviewOnDevice,
} from "@/lib/finance-sharing/portfolio-review-cache";
import {
  resetMarketCurrency,
  setMarketCurrencyRate,
  setMarketCurrencyRegion,
} from "@/lib/finance/market-currency-store";
import { toMoverGroups } from "@/lib/finance/market-mover-rows";
import type { KaiHomeInsightsV2, KaiHomeRenaissanceItem } from "@/lib/services/api-service";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { SecureResourceCacheService } from "@/lib/services/secure-resource-cache-service";
import { toInvestorDecisionLabel } from "@/lib/copy/investor-language";
import type { AnalysisHistoryEntry } from "@/lib/services/finance-history-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { prepareStockDebate } from "@/lib/finance/prepare-stock-debate";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { KaiProfileService } from "@/lib/services/finance-profile-service";
import {
  getEffectiveInvestingPersona,
  inferPortfolioBehaviorPersona,
} from "@/lib/finance/investing-persona";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { PortfolioAgentReview } from "@/components/finance/advisor/portfolio-agent-review";
import type { PortfolioReviewController } from "@/lib/finance-sharing/use-portfolio-review";
import { CacheProvider, useCache } from "@/lib/cache/cache-context";
import { applyStatementHoldingsEdit } from "@/lib/finance/brokerage/statement-holdings-edit";
import { getActiveStatementSnapshotId, getStatementPortfolio } from "@/lib/finance/brokerage/financial-sources";
import { HoldingGainLoss } from "@/components/finance/holdings/holding-gain-loss";
import type { HoldingMobileCardViewModel } from "@/components/finance/holdings/holding-mobile-card";
import { PortfolioValueCard } from "@/components/finance/cards/portfolio-value-card";
import { PerformanceStrip } from "@/components/finance/performance/performance-strip";
import { ConcentrationCard } from "@/components/finance/performance/performance-cards";
import { PortfolioAllocationBreakdown } from "@/components/finance/charts/portfolio-allocation-breakdown";
import { RiaPicksList } from "@/components/finance/cards/renaissance-market-list";
import { marketNewsImageUrl } from "@/components/finance/cards/market-news-briefing";
import { resolvePortfolioCurrency } from "@/lib/finance/market-value-format";

describe("Finance revamp regressions", () => {
  it("maps committee decisions to plain Buy, Hold, and Sell labels (never bare REDUCE)", () => {
    expect(toInvestorDecisionLabel("buy", false).label).toBe("BUY");
    expect(toInvestorDecisionLabel("hold", false).label).toBe("HOLD");
    expect(toInvestorDecisionLabel("hold", null).label).toBe("HOLD");
    expect(toInvestorDecisionLabel("hold", true).label).toBe("HOLD");
    expect(toInvestorDecisionLabel("reduce", true).label).toBe("SELL");
    expect(toInvestorDecisionLabel("sell", false).label).toBe("SELL");
    expect(toInvestorDecisionLabel("reduce", null).guidance).toMatch(/^If you own shares.*selling part or all/);
    expect(toInvestorDecisionLabel("sell", null).guidance).toMatch(/^If you own shares.*selling/);
  });

  it("renders decisive verdict, targets, bull/bear cases, action plan, and strips committee boilerplate", () => {
    const entry: AnalysisHistoryEntry = {
      ticker: "HSY",
      timestamp: "2026-12-07T22:57:00Z",
      decision: "hold",
      confidence: 0.72,
      consensus_reached: true,
      agent_votes: {
        fundamental: "hold",
        sentiment: "bullish",
        valuation: "undervalued",
      },
      final_statement:
        "After 2 rounds of analysis, the committee has reached a unanimous decision to HOLD with 50% confidence.",
      raw_card: {
        company_name: "The Hershey Company",
        owns_position: false,
        company_strength_score: 7.4,
        market_trend_label: "Bullish",
        market_trend_score: 6.8,
        fair_value_label: "Undervalued",
        fair_value_score: 7.6,
        fair_value_gap_pct: 12.5,
        short_recommendation:
          "Hold HSY while cocoa input margins normalize; add on weakness below $175.",
        market_snapshot: {
          last_price: 186.5,
          change_pct: 1.45,
          market_cap: 38_000_000_000,
          pe_ratio: 19.4,
          pb_ratio: 8.2,
          source: "yahoo_finance",
        },
        price_targets: {
          conservative: 175,
          base_case: 210,
          optimistic: 235,
        },
        price_target_consensus: {
          analyst_count: 22,
          base_case_basis: "median",
          source: "Yahoo Finance",
          retrieved_at: "2026-12-07T22:00:00Z",
          currency: "USD",
        },
        key_metrics: { fundamental: { fcf_billions: 1.82 } },
        quant_metrics: { revenue_cagr_3y: 0.07 },
        fundamental_insight: {
          summary: "Hershey generates durable free cash flow ($1.82B) with strong confectionery brand share.",
          bull_case: "Pricing power and brand moat support margin recovery.",
          bear_case: "Elevated cocoa costs pressure near-term gross margins.",
        },
        sentiment_insight: {
          summary:
            "After 2 rounds of analysis, the committee has reached a unanimous decision to HOLD with 50% confidence.",
          key_catalysts: ["Q4 margin guidance", "Cocoa futures pullback"],
        },
        valuation_insight: {
          summary:
            "After 2 rounds of analysis, the committee has reached a unanimous decision to HOLD with 50% confidence.",
        },
        llm_synthesis: {
          thesis: "HSY is a quality compounder trading at a discount, but near-term margin pressure warrants a disciplined HOLD.",
          key_drivers: ["Leading North American confectionery share", "Strong $1.82B free cash flow"],
          key_risks: ["Cocoa cost volatility", "Volume elasticity after price increases"],
          action_plan: [
            "Hold existing shares and collect the dividend while margins stabilize.",
            "Set a buy alert near $175 for improved margin of safety.",
          ],
          watchlist_triggers: ["Gross margin rebound above 44%", "Sustained cocoa pullback"],
          horizon_fit: "Best suited for 3-5 year defensive dividend investors.",
        },
      },
    };

    const { rerender } = render(<AnalysisSummaryView entry={entry} embedded showHeader={false} />);

    // Clear BUY / HOLD / SELL call (never WATCH)
    expect(screen.getAllByText("HOLD").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("WATCH")).toBeNull();
    expect(screen.getByText("72% confidence")).toBeVisible();

    // Committee votes & thesis
    expect(screen.getByText("Fundamentals:")).toBeVisible();
    expect(screen.getByText("Sentiment:")).toBeVisible();
    expect(screen.getByText("Valuation:")).toBeVisible();
    expect(
      screen.getByText(
        "HSY is a quality compounder trading at a discount, but near-term margin pressure warrants a disciplined HOLD."
      )
    ).toBeVisible();

    // Committee boilerplate stripped from pillar descriptions
    expect(
      screen.queryByText(/After 2 rounds of analysis, the committee has reached a unanimous decision/i)
    ).toBeNull();
    expect(screen.getByText(/Key market signals: Q4 margin guidance/i)).toBeVisible();

    // Price targets, key valuation multiples, bull/bear, action plan & triggers
    expect(screen.getByText("Analyst Price Targets")).toBeVisible();
    expect(screen.getByText(/Consensus across 22 Wall Street analysts/i)).toBeVisible();
    expect(screen.getByText("Median $210.00")).toBeVisible();
    expect(screen.getByText("At analysis $186.50")).toBeVisible();
    expect(screen.getByText(/Yahoo Finance · Retrieved/)).toBeVisible();
    expect(screen.getByText("$1.8B")).toBeVisible();
    expect(screen.getByText("+7.0%")).toBeVisible();
    expect(screen.getByText("19.4x")).toBeVisible();
    expect(screen.getByText("Bull Case")).toBeVisible();
    expect(screen.getByText("Key Risks")).toBeVisible();
    expect(screen.getByText("Recommended Action Plan")).toBeVisible();
    expect(screen.getByText("What Would Change This Call")).toBeVisible();
    expect(screen.getByText("What to consider")).toBeVisible();

    rerender(<AnalysisSummaryView entry={{
      ...entry,
      confidence: 0,
      raw_card: { ...entry.raw_card, analysis_degraded: true,
        degraded_agents: ["fundamental", "market sources", "sentiment", "valuation"] },
    }} embedded showHeader={false} />);
    expect(screen.getAllByText("REVIEW")[0]).toBeVisible();
    expect(screen.queryByText("0% conviction")).toBeNull();
    expect(screen.queryByText(/Hold HSY while cocoa input margins normalize/)).toBeNull();
    expect(screen.queryByText(/warrants a disciplined HOLD/)).toBeNull();
    expect(screen.queryByText("Recommended Action Plan")).toBeNull();
    expect(screen.queryByText("Fundamentals:")).toBeNull();
    expect(screen.queryByText("Sentiment:")).toBeNull();
    expect(screen.queryByText("Valuation:")).toBeNull();
    expect(screen.getByText("Median $210.00")).toBeVisible();

  });

  it("withholds a saved fair value comparison when the quote and target currencies differ", () => {
    const entry: AnalysisHistoryEntry = {
      ticker: "TEST",
      timestamp: "2026-12-07T22:57:00Z",
      decision: "hold",
      confidence: 0.6,
      consensus_reached: false,
      agent_votes: {},
      final_statement: "Monitor earnings.",
      raw_card: {
        market_snapshot: { last_price: 100, currency: "USD" },
        fair_value_label: "Undervalued",
        fair_value_score: 8.6,
        fair_value_gap_pct: 14.5,
        price_targets: { base_case: 114.5 },
        price_target_consensus: { currency: "CAD" },
      },
    };
    const { rerender } = render(<AnalysisSummaryView entry={entry} />);
    expect(screen.getByText("The saved quote and analyst target use different currencies.")).toBeVisible();
    expect(screen.getByText("Analyst Price Targets")).toBeVisible();
    expect(screen.queryByText(/14[.]5%/)).toBeNull();
    expect(screen.queryByText("Undervalued")).toBeNull();

    rerender(<AnalysisSummaryView entry={{
      ...entry,
      raw_card: { ...entry.raw_card, price_targets: {}, price_target_consensus: undefined },
    }} />);
    expect(screen.getByText("+14.5% vs fair value at analysis")).toBeVisible();
    expect(screen.getByText("Undervalued")).toBeVisible();
  });

  it("supports Gainers & Losers / Most Active tab switching and row expansion when showControls is enabled", () => {
    const makeRow = (symbol: string, changePct: number) => ({
      symbol,
      companyName: `${symbol} Corp`,
      price: 120,
      changePct,
      volume: 12_500_000,
      sparkline: [115, 117, 118, 120],
      degraded: false,
      asOf: "2026-12-07T16:00:00Z",
    });

    const groups = {
      gain: [
        makeRow("NVDA", 5.2),
        makeRow("AVGO", 4.1),
        makeRow("META", 3.4),
        makeRow("MSFT", 2.9),
      ],
      lose: [
        makeRow("INTC", -4.8),
        makeRow("NKE", -3.2),
        makeRow("BA", -2.5),
        makeRow("PFE", -1.9),
      ],
      active: [makeRow("TSLA", 1.8), makeRow("AAPL", 0.9)],
    };

    const onSelect = vi.fn();
    render(<OneMarketMovers groups={groups} onSelect={onSelect} showControls />);

    // Default shows top 3 gainers & losers, hiding 4th row until expanded
    expect(screen.getByText("NVDA")).toBeVisible();
    expect(screen.queryByText("MSFT")).toBeNull();

    // Expand to show more movers
    fireEvent.click(screen.getByRole("button", { name: /Show more movers/i }));
    expect(screen.getByText("MSFT")).toBeVisible();
    expect(screen.getByText("PFE")).toBeVisible();

    // Switch to Most Active tab
    fireEvent.click(screen.getByRole("tab", { name: "Most Active" }));
    expect(screen.getByText("TSLA")).toBeVisible();
    expect(screen.getByText("AAPL")).toBeVisible();
  });


  it("keeps Most Active available when a balanced India view has no losing quotes", () => {
    const active = Array.from({ length: 8 }, (_, index) => ({
      symbol: "NSE" + (index + 1),
      company_name: "NSE company " + (index + 1),
      volume: 8000 - index,
      price: 100,
      change_pct: 1,
    }));
    const payload = { movers: { gainers: active, losers: [], active } } as KaiHomeInsightsV2;
    const onSelect = vi.fn();
    render(<OneMarketMovers groups={toMoverGroups(payload, 8)} balanced linkable={false} showControls onSelect={onSelect} />);
    expect(screen.getByText("Movers are not available right now.")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Most Active" }));
    expect(screen.getByText("NSE5")).toBeVisible();
    expect(screen.queryByText("NSE8")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Show more movers/i }));
    fireEvent.click(screen.getByText("NSE8"));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ symbol: "NSE8" }));
  });

  it("preserves native USD currency on Stock Analysis even when Market currency mode is India (INR)", () => {
    setMarketCurrencyRegion("owner-1", "IN");
    setMarketCurrencyRate({ rate: 92.5, asOf: "2026-12-08", stale: false });
    try {
      const entry: AnalysisHistoryEntry = {
        ticker: "HSY",
        timestamp: "2026-12-08T18:00:00Z",
        decision: "hold",
        confidence: 0.72,
        consensus_reached: true,
        agent_votes: { fundamental: "hold", sentiment: "neutral", valuation: "fair" },
        final_statement: "Hold HSY while margins stabilize.",
        raw_card: {
          market_snapshot: {
            last_price: 181.89,
            currency: "USD",
            market_cap: 36_890_000_000,
            pe_ratio: 26.5,
          },
          price_targets: { conservative: 154, base_case: 180.81, optimistic: 228 },
          price_target_consensus: {
            analyst_count: 21,
            base_case_basis: "mean",
            source: "Yahoo Finance",
            currency: "USD",
          },
          key_metrics: { fundamental: { fcf_billions: 1.82 } },
        },
      };
      const { container } = render(<AnalysisSummaryView entry={entry} embedded showHeader />);
      expect(screen.getByText("$181.89")).toBeVisible();
      expect(screen.getByText("Mean $180.81")).toBeVisible();
      expect(screen.getByText("$36.9B")).toBeVisible();
      expect(container.textContent).not.toContain("₹");
    } finally {
      resetMarketCurrency();
    }
  });

  it("normalizes near-zero negative percent in OneMarketMovers without rendering -0.00%", () => {
    const groups = {
      gain: [],
      lose: [],
      active: [
        {
          symbol: "GRAB",
          companyName: "Grab Holdings Limited",
          price: 4.5,
          changePct: -0.001,
          volume: 42_000_000,
          sparkline: [4.5, 4.5],
          degraded: false,
          asOf: "2026-12-08T16:00:00Z",
        },
      ],
    };
    const { container } = render(<OneMarketMovers groups={groups} showControls />);
    fireEvent.click(screen.getByRole("tab", { name: "Most Active" }));
    expect(screen.getByText("0.00%")).toBeVisible();
    expect(container.textContent).not.toContain("-0.00%");
  });

  it("hides near-zero P/B ratio like BRK-B as Unavailable while preserving 0.00× Debt / equity", () => {
    const brkRow: KaiHomeRenaissanceItem = {
      symbol: "BRK-B",
      quote_symbol: "BRK-B",
      company_name: "Berkshire Hathaway Inc.",
      sector: "Financials",
      tier: "ACE",
      tier_rank: 1,
      conviction_weight: 0.9,
      recommendation_bias: "BUY",
      investment_thesis: "Fortress balance sheet.",
      fcf_billions: 25.0,
      price: 578.0,
      change_pct: 0.4,
      volume: 3_000_000,
      market_cap: 1_050_000_000_000,
      company_facts: {
        symbol: "BRK-B",
        currency: "USD",
        market_cap: 1_050_000_000_000,
        pe_ratio: 21.4,
        pb_ratio: 0.0005,
        debt_to_equity: 0.0,
        summary: "Diversified holding company.",
      },
      source_tags: ["renaissance"],
      degraded: false,
      alias_repaired: false,
      as_of: "2026-12-08T16:00:00Z",
    };
    render(<StockDetailContent row={brkRow} />);
    const pbTerm = screen.getByText("P/B");
    expect(pbTerm.nextElementSibling?.textContent).toBe("Unavailable");
    const peTerm = screen.getByText("P/E (TTM)");
    expect(peTerm.nextElementSibling?.textContent).toBe("21.40×");
    const deTerm = screen.getByText("Debt / equity");
    expect(deTerm.nextElementSibling?.textContent).toBe("0.00×");
  });

  it("replaces committee boilerplate in DecisionCard Verdict Rationale with synthesis thesis", () => {
    render(
      <DecisionCard
        result={{
          ticker: "HSY",
          decision: "hold",
          confidence: 0.72,
          consensus_reached: true,
          final_statement:
            "After 2 rounds of analysis, the committee has reached a unanimous decision to HOLD with 50% confidence.",
          raw_card: {
            debate_digest:
              "After 2 rounds of analysis, the committee has reached a unanimous decision to HOLD with 50% confidence.",
            llm_synthesis: {
              thesis: "Strong cash flow supports holding while cocoa margins recover.",
            },
          },
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Rationale & fundamentals" }));
    expect(
      screen.getByText("Strong cash flow supports holding while cocoa margins recover."),
    ).toBeVisible();
    expect(
      screen.queryByText(/After 2 rounds of analysis, the committee has reached/i),
    ).toBeNull();
  });

  it("serves saved portfolio review from in-memory session cache on warm reopen and invalidates on epoch change", async () => {
    clearPortfolioReviewMemoryCache();
    const writeSpy = vi
      .spyOn(SecureResourceCacheService, "writeRequired")
      .mockResolvedValue(undefined);
    const readSpy = vi.spyOn(SecureResourceCacheService, "read").mockResolvedValue(null);
    const context: FinanceShareContext = {
      userId: "owner-cache-test",
      vaultKey: "vault-key",
      vaultOwnerToken: "owner-token",
      getIdToken: async () => "id-token",
      isCurrent: () => true,
      isSessionCurrent: () => true,
    };
    const saved = {
      digest: "digest-1",
      review: {
        score: 78,
        takeaway: "Balanced core holdings.",
        reason: "Broad equity allocation fits your horizon.",
        next_step: "Review top weight quarterly.",
        advisor_reason: null,
      },
    };
    try {
      await savePortfolioReviewOnDevice(context, saved, 1);
      const warm = await readSavedPortfolioReview(context);
      expect(warm).toEqual(saved);
      expect(readSpy).not.toHaveBeenCalled();

      advanceVaultSessionEpoch();
      const afterEpoch = await readSavedPortfolioReview(context);
      expect(afterEpoch).toBeNull();
      expect(readSpy).toHaveBeenCalledTimes(1);
    } finally {
      writeSpy.mockRestore();
      readSpy.mockRestore();
      clearPortfolioReviewMemoryCache();
    }
  });

  it("keeps StockDetailContent spot price and market cap in native USD under India currency mode while preserving INR listings", () => {
    setMarketCurrencyRegion("IN");
    setMarketCurrencyRate(88);
    try {
      const usRow = {
        symbol: "HSY",
        quote_symbol: "HSY",
        company_name: "The Hershey Company",
        price: 186.5,
        change_pct: 1.45,
        market_cap: 38_000_000_000,
        fcf_billions: 1.82,
        tier: "Tier 1",
        degraded: false,
      } as unknown as KaiHomeRenaissanceItem;

      const { unmount } = render(
        <StockDetailContent
          row={usRow}
          market="US"
          quoteCurrency="USD"
          facts={{
            symbol: "HSY",
            market_cap: 38_000_000_000,
            currency: "USD",
            pe_ratio: 19.4,
            pb_ratio: 8.2,
            debt_to_equity: 1.1,
            source: "Yahoo Finance",
          }}
        />,
      );
      expect(screen.getByText("$186.50")).toBeVisible();
      expect(screen.getByText(/^\$38(?:\.00)?B$/)).toBeVisible();
      expect(screen.queryByText(/₹/)).toBeNull();
      unmount();

      const inRow = {
        symbol: "RELIANCE",
        quote_symbol: "RELIANCE.NS",
        company_name: "Reliance Industries",
        price: 1412.5,
        change_pct: 0.75,
        market_cap: 120_000_000,
        degraded: false,
      } as unknown as KaiHomeRenaissanceItem;

      render(
        <StockDetailContent
          row={inRow}
          market="IN"
          quoteCurrency="INR"
          marketMover
          facts={{
            symbol: "RELIANCE.NS",
            market_cap: 120_000_000,
            currency: "INR",
            pe_ratio: 24.5,
            source: "Yahoo Finance",
          }}
        />,
      );
      expect(screen.getByText("₹1,412.50")).toBeVisible();
      expect(screen.getByText(/^₹12(?:\.0+)?\s*Cr$/)).toBeVisible();
    } finally {
      resetMarketCurrency();
    }
  });

  it("reuses in-memory financial domain during prepareStockDebate without triggering remote PKM loads", async () => {
    const userId = "debate-cache-user";
    const cache = CacheService.getInstance();
    cache.set(CACHE_KEYS.DOMAIN_DATA(userId, "financial"), {
      profile: {
        schema_version: 3,
        preferences: {
          investment_horizon: "long_term",
          drawdown_response: "stay",
          volatility_preference: "moderate",
          risk_score: 3,
          risk_profile: "balanced",
        },
        setup: { completed: true, skipped_preferences: false, version: 3 },
        updated_at: "2026-12-08T00:00:00Z",
      },
      portfolio: { holdings: [] },
    });
    const staleFirstSpy = vi.spyOn(PkmDomainResourceService, "getStaleFirst");
    const loadDomainSpy = vi.spyOn(PersonalKnowledgeModelService, "loadDomainData");
    const profileSpy = vi.spyOn(KaiProfileService, "getProfile");
    try {
      const prepared = await prepareStockDebate({
        userId,
        vaultKey: "vault-key",
        vaultOwnerToken: "owner-token",
      });
      expect(prepared.effectiveRiskProfile).toBe("balanced");
      expect(staleFirstSpy).not.toHaveBeenCalled();
      expect(loadDomainSpy).not.toHaveBeenCalled();
      expect(profileSpy).not.toHaveBeenCalled();
    } finally {
      staleFirstSpy.mockRestore();
      loadDomainSpy.mockRestore();
      profileSpy.mockRestore();
      cache.clear();
    }
  });

  it("keeps stockDetail PriceHistoryChart delta and labels in native USD under India mode while keeping INR native", () => {
    setMarketCurrencyRegion("IN");
    setMarketCurrencyRate(88);
    try {
      const { unmount } = render(
        <PriceHistoryChart
          data={[
            { date: "2026-11-10", value: 174.3 },
            { date: "2026-12-09", value: 178.82 },
          ]}
          label="Price history"
          currency="USD"
          stockDetail
        />,
      );
      expect(screen.getByText(/\+\$4\.52/)).toBeVisible();
      expect(screen.queryByText(/₹/)).toBeNull();
      unmount();

      render(
        <PriceHistoryChart
          data={[
            { date: "2026-11-10", value: 390 },
            { date: "2026-12-09", value: 402.35 },
          ]}
          label="Price history"
          currency="INR"
          stockDetail
        />,
      );
      expect(screen.getByText(/\+₹12\.35/)).toBeVisible();
    } finally {
      resetMarketCurrency();
    }
  });

  it("infers real portfolio risk posture directly from holdings without waiting for questionnaires", () => {
    const growthModel = mapPortfolioToDashboardViewModel({
      total_value: 100000,
      account_summary: { cash_balance: 5000 },
      holdings: [
        { symbol: "NVDA", name: "NVIDIA", quantity: 100, price: 450, market_value: 45000, asset_type: "Common Stock" },
        { symbol: "AAPL", name: "Apple", quantity: 250, price: 200, market_value: 50000, asset_type: "Common Stock" },
        { symbol: "CASH", name: "Cash", quantity: 5000, price: 1, market_value: 5000, is_cash_equivalent: true },
      ],
    });
    const growthInferred = inferPortfolioBehaviorPersona(growthModel);
    expect(growthInferred?.kind).toBe("growth");
    expect(growthInferred?.summary).toMatch(/95% equities/);

    const emptyPrefs = {
      investment_horizon: null,
      drawdown_response: null,
      volatility_preference: null,
      loss_capacity: null,
      detailed_assessment_v1: null,
    };
    const effective = getEffectiveInvestingPersona(emptyPrefs, growthModel);
    expect(effective.kind).toBe("growth");
    expect(effective.source).toBe("portfolio");

    const cautiousModel = mapPortfolioToDashboardViewModel({
      total_value: 100000,
      account_summary: { cash_balance: 70000 },
      holdings: [
        { symbol: "VOO", name: "Vanguard S&P 500", quantity: 60, price: 500, market_value: 30000, asset_type: "ETF" },
        { symbol: "CASH", name: "Cash", quantity: 70000, price: 1, market_value: 70000, is_cash_equivalent: true },
      ],
    });
    expect(inferPortfolioBehaviorPersona(cautiousModel)?.kind).toBe("careful");
  });

  it("exposes actionable 3-step profile and advisor CTAs inside PortfolioAgentReview", () => {
    const model = mapPortfolioToDashboardViewModel({
      total_value: 100000,
      holdings: [
        { symbol: "NVDA", name: "NVIDIA", quantity: 100, price: 600, market_value: 60000, asset_type: "Common Stock" },
        { symbol: "MSFT", name: "Microsoft", quantity: 100, price: 400, market_value: 40000, asset_type: "Common Stock" },
      ],
    });
    const onConnectAdvisor = vi.fn();
    const controller = {
      state: { status: "ready" },
      input: {
        digest: "d1",
        sourceFence: "s1",
        model,
        preferences: {
          investment_horizon: null,
          investment_horizon_selected_at: null,
          investment_horizon_anchor_at: null,
          drawdown_response: null,
          drawdown_response_selected_at: null,
          volatility_preference: null,
          volatility_preference_selected_at: null,
          loss_capacity: null,
          detailed_assessment_v1: null,
          risk_score: null,
          risk_profile: null,
          risk_profile_selected_at: null,
        },
        payload: {
          position_count: 2,
          top_positions: [],
          allocation: [],
          history_available: false,
          persona: "growth",
          horizon: null,
          loss_capacity: null,
          assessable: false,
        },
      },
      review: {
        score: null,
        takeaway: "High equity concentration across two stocks.",
        reason: "Top two names make up 100% of holdings.",
        next_step: "Consider diversifying across sectors.",
        advisor_reason: "A human advisor can help plan a tax-aware rebalance.",
      },
      refresh: vi.fn(),
    } as unknown as PortfolioReviewController;

    const context: FinanceShareContext = {
      userId: "owner-1",
      vaultKey: "k",
      vaultOwnerToken: "t",
      getIdToken: async () => "id",
      isCurrent: () => true,
      isSessionCurrent: () => true,
    };

    render(
      <PortfolioAgentReview
        context={context}
        initialModel={model}
        controller={controller}
        onConnectAdvisor={onConnectAdvisor}
      />,
    );

    expect(screen.getByText("Growth-oriented · From holdings")).toBeVisible();
    expect(screen.getByTestId("portfolio-behavior-summary")).toHaveTextContent(/100% equities/);
    expect(screen.getByRole("button", { name: "Complete persona" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Complete 3-step profile" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Browse verified advisors/ }));
    expect(onConnectAdvisor).toHaveBeenCalledOnce();
  });

  it("resolves active statement snapshot holdings and cash in prepareStockDebate instead of stale legacy root portfolio arrays", async () => {
    const userId = "debate-active-snapshot-user";
    const cache = CacheService.getInstance();
    const staleHoldings = Array.from({ length: 151 }, (_, idx) => ({
      symbol: `OLD${idx}`,
      name: `Stale ${idx}`,
      quantity: 1,
      market_value: 10,
    }));
    cache.set(CACHE_KEYS.DOMAIN_DATA(userId, "financial"), {
      pkm_contract_version: "7.0.0",
      portfolio: { holdings: staleHoldings, total_value: 1510, cash_balance: 0 },
      sources: {
        active_source: "statement",
        statement: {
          active_snapshot_id: "snap-active",
          snapshots: [
            {
              id: "snap-active",
              canonical_v2: {
                total_value: 410018.75,
                cash_balance: 18450.25,
                account_summary: { ending_value: 410018.75, cash_balance: 18450.25 },
                holdings: [
                  { symbol: "VOO", name: "Vanguard S&P 500 ETF", quantity: 130, price: 554.25, market_value: 72052.5 },
                  { symbol: "HSY", name: "The Hershey Company", quantity: 100, price: 178.82, market_value: 17882 },
                ],
              },
            },
          ],
        },
      },
      profile: {
        schema_version: 3,
        preferences: {
          investment_horizon: "long_term",
          drawdown_response: "stay",
          volatility_preference: "moderate",
          risk_score: 3,
          risk_profile: "balanced",
        },
        setup: { completed: true, skipped_preferences: false, version: 3 },
        updated_at: "2026-12-10T00:00:00Z",
      },
    });
    try {
      const prepared = await prepareStockDebate({
        userId,
        vaultKey: "vault-key",
        vaultOwnerToken: "owner-token",
      });
      const debate = (prepared.context?.debate_context ?? {}) as {
        portfolio_snapshot?: {
          holdings_count?: number;
          non_cash_holdings_count?: number;
          cash_positions_count?: number;
          cash_balance?: number;
        };
      };
      expect(debate.portfolio_snapshot?.non_cash_holdings_count).toBe(2);
      expect(debate.portfolio_snapshot?.cash_positions_count).toBe(1);
      expect(debate.portfolio_snapshot?.holdings_count).toBe(3);
      expect(debate.portfolio_snapshot?.cash_balance).toBe(18450.25);
    } finally {
      cache.clear();
    }
  });

  it("preserves multi-snapshot financial domain envelopes in CacheProvider.setPortfolioData so active_snapshot_id never drops to null", () => {
    const userId = "multi-snapshot-cache-user";
    const cache = CacheService.getInstance();
    const multiSnapshotEnvelope = {
      sources: {
        active_source: "statement",
        statement: {
          active_snapshot_id: "snap-2026-11-30",
          snapshots: [
            {
              id: "snap-2026-11-30",
              canonical_v2: {
                total_value: 410018.75,
                cash_balance: 18450.25,
                account_summary: { ending_value: 410018.75, cash_balance: 18450.25 },
                holdings: [{ symbol: "VOO", name: "Vanguard S&P 500 ETF", quantity: 130, price: 554.25, market_value: 72052.5 }],
              },
            },
            {
              id: "snap-older",
              canonical_v2: {
                total_value: 1000,
                holdings: [{ symbol: "AAPL", name: "Apple Inc.", quantity: 5, price: 200, market_value: 1000 }],
              },
            },
          ],
        },
      },
      profile: {
        schema_version: 3,
        preferences: { investment_horizon: "long_term", risk_profile: "balanced", risk_score: 3 },
      },
    };
    cache.set(CACHE_KEYS.DOMAIN_DATA(userId, "financial"), multiSnapshotEnvelope);

    function TriggerBarePortfolioWrite() {
      const { setPortfolioData } = useCache();
      return (
        <button
          type="button"
          onClick={() =>
            setPortfolioData(userId, {
              holdings: [{ symbol: "VOO", name: "Vanguard S&P 500 ETF", quantity: 130, price: 554.25, market_value: 72052.5 }],
              total_value: 410018.75,
            })
          }
        >
          Write bare portfolio
        </button>
      );
    }

    try {
      render(
        <CacheProvider>
          <TriggerBarePortfolioWrite />
        </CacheProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Write bare portfolio" }));
      const preserved = cache.get<Record<string, unknown>>(CACHE_KEYS.DOMAIN_DATA(userId, "financial"));
      expect(getActiveStatementSnapshotId(preserved)).toBe("snap-2026-11-30");
    } finally {
      cache.clear();
    }
  });

  it("supports back-to-back applyStatementHoldingsEdit saves using canonical getStatementPortfolio baseline without stale-signature errors", () => {
    const initialFinancial: Record<string, unknown> = {
      sources: {
        active_source: "statement",
        statement: {
          active_snapshot_id: "snap-active",
          snapshots: [
            {
              id: "snap-active",
              canonical_v2: {
                total_value: 29150,
                cash_balance: 0,
                account_summary: { ending_value: 29150, equities_value: 29150, cash_balance: 0, change_in_value: 0 },
                holdings: [
                  { entry_id: "lot-schd", symbol: "SCHD", name: "Schwab US Dividend Equity ETF", quantity: 150, price: 81, market_value: 12150, cost_basis: 10659, asset_type: "equity" },
                  { entry_id: "lot-xom", symbol: "XOM", name: "Exxon Mobil Corp.", quantity: 150, price: 113.3333, market_value: 17000, cost_basis: 17623, asset_type: "equity" },
                ],
              },
            },
            {
              id: "snap-older",
              canonical_v2: {
                total_value: 1000,
                holdings: [{ entry_id: "lot-aapl", symbol: "AAPL", name: "Apple Inc.", quantity: 5, price: 200, market_value: 1000 }],
              },
            },
          ],
        },
      },
    };

    const baseBeforeSave1 = getStatementPortfolio(initialFinancial)!;
    const editedSave1 = {
      ...baseBeforeSave1,
      holdings: baseBeforeSave1.holdings!.map((h) =>
        h.symbol === "SCHD" ? { ...h, asset_type: "other", asset_class: "other" } : h,
      ),
    };
    const afterSave1 = applyStatementHoldingsEdit(
      initialFinancial,
      editedSave1,
      baseBeforeSave1,
      "snap-active",
      "2026-12-10T12:00:00Z",
    );

    const canonicalAfterSave1 = getStatementPortfolio(afterSave1)!;
    const editedSave2 = {
      ...canonicalAfterSave1,
      holdings: canonicalAfterSave1.holdings!.map((h) =>
        h.symbol === "SCHD" ? { ...h, asset_type: "equity", asset_class: "equity" } : h,
      ),
    };
    const afterSave2 = applyStatementHoldingsEdit(
      afterSave1,
      editedSave2,
      canonicalAfterSave1,
      "snap-active",
      "2026-12-10T12:01:00Z",
    );
    const finalPortfolio = getStatementPortfolio(afterSave2)!;
    expect(finalPortfolio.holdings?.find((h) => h.symbol === "SCHD")?.asset_type).toBe("equity");
  });

  it("formats negative holding gain/loss percentages with a typographic minus sign matching dollar losses", () => {
    const lossHolding = {
      gainLossValue: -1452,
      gainLossPct: -7.36,
      costBasis: 19730,
      currency: "USD",
      isCash: false,
      pendingDelete: false,
    } as HoldingMobileCardViewModel;
    render(<HoldingGainLoss holding={lossHolding} showPercentage />);
    expect(screen.getByText("−$1,452.00 · −7.36%")).toBeInTheDocument();
  });

  it("renders a calm Public research view connect-portfolio banner for zero-holding stock analysis and hides it when personalized", () => {
    const baseEntry: AnalysisHistoryEntry = {
      ticker: "AAPL",
      timestamp: "2026-12-12T00:00:00Z",
      decision: "BUY",
      confidence: 0.84,
      consensus_reached: true,
      final_statement: "Buy on recurring cash flow durability.",
      raw_card: {
        context_integrity: {
          pkm_context_present: false,
          renaissance_context_present: true,
          personalization_tier: "public_only",
        },
        pkm_context: { holdings_count: 0 },
      },
    };
    const { rerender } = render(<AnalysisSummaryView entry={baseEntry} showHeader={false} />);
    expect(screen.getByTestId("analysis-public-only-upsell")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Connect portfolio/i })).toHaveAttribute(
      "href",
      "/one/finance/import",
    );

    rerender(
      <AnalysisSummaryView
        entry={{
          ...baseEntry,
          raw_card: {
            context_integrity: {
              pkm_context_present: true,
              renaissance_context_present: true,
              personalization_tier: "portfolio_personalized",
            },
            pkm_context: { holdings_count: 12 },
          },
        }}
        showHeader={false}
      />,
    );
    expect(screen.queryByTestId("analysis-public-only-upsell")).toBeNull();
  });

  it("projects cash-flow totals, holdings snapshot, concentration, winners/losers, risk profile, and saved stock verdicts into Consented Financial Summary without leaking account numbers or device-local reviews", async () => {
    const { formatConsentedFinancialSummary } = await import("@/lib/agent/agent-pkm-memory");
    const summary = formatConsentedFinancialSummary({
      account_number: "9999-SECRET-ACCT",
      derived_v1: {
        monthly_cash_flow: { inflow: 14500, outflow: -8200, net: 6300 },
        recurring_bills: [{ merchant: "AWS" }, { merchant: "PG&E" }],
      },
      portfolio: {
        total_value: 410018.75,
        cash_value: 18450,
        holdings: [
          { symbol: "VOO", market_value: 72053, cost_basis: 58318 },
          { symbol: "AAPL", market_value: 44113, unrealized_gain_loss_pct: 18.4 },
          { symbol: "JNJ", market_value: 18278, unrealized_gain_loss_pct: -7.4 },
        ],
      },
      profile: { risk_profile: "aggressive_growth" },
      portfolio_review: { score: 82, takeaway: "Well diversified across 12 positions." },
      analysis_history: {
        AAPL: [{ ticker: "AAPL", decision: "hold", confidence: 0.72, timestamp: "2026-12-11T18:00:00Z" }],
        NVDA: [{ ticker: "NVDA", decision: "buy", confidence: 0.85, timestamp: "2026-12-12T06:00:00Z" }],
      },
    });
    expect(summary).toContain("## Consented Financial Summary");
    expect(summary).toContain("Monthly Cash Flow: inflow $14,500, outflow $8,200, net +$6,300");
    expect(summary).toContain("Recurring Bills Count: 2");
    expect(summary).toContain("Recurring Bills: AWS, PG&E");
    expect(summary).toContain("Portfolio Snapshot: 3 holdings, total $410,019");
    expect(summary).toContain("Portfolio Posture: top 5 weight 32.8%, cash cushion 4.5% ($18,450)");
    expect(summary).toContain("Portfolio Movers: 2 up, 1 down; top winner VOO (+23.6%); weakest JNJ (-7.4%)");
    expect(summary).not.toContain("Portfolio Health Score");
    expect(summary).toContain("Investor Profile: Aggressive Growth");
    expect(summary).toContain("Saved Stock Analyses: NVDA BUY (85%, 2026-12-12); AAPL HOLD (72%, 2026-12-11)");
    expect(summary).not.toContain("9999-SECRET-ACCT");
  });

  it("never converts US holdings or US stock quotes to INR when Market mode is India, preserves INR portfolios, omits Cap unavailable, and filters ChartMill thumbnails", () => {
    setMarketCurrencyRegion("owner", "IN");
    setMarketCurrencyRate({ rate: 90, asOf: "2026-12-13", stale: false });
    try {
      const { container, unmount } = render(
        <div>
          <PortfolioValueCard
            value={410018.75}
            change={12500}
            changePct={3.14}
            invested={391569}
            cash={18450}
            currency="USD"
            sourceLabel="Statement"
            period="Dec 13, 2026"
          />
          <PerformanceStrip
            value={410018.75}
            sinceBought={{ gain: 87150, pct: 28.6, covered: 12, eligible: 12 }}
            invested={391569}
            cash={18450}
            period="Current portfolio snapshot"
            currency="USD"
          />
          <ConcentrationCard
            data={[{ symbol: "VOO", name: "Vanguard S&P 500 ETF", marketValue: 72053, weightPct: 17.6 }]}
            label="Diversified"
            currency="USD"
          />
          <PortfolioAllocationBreakdown
            data={[{ name: "Equities", value: 391569 }]}
            totalValue={410018.75}
            currency="USD"
          />
          <RiaPicksList
            rows={[
              {
                symbol: "AAPL",
                quote_symbol: "AAPL",
                company_name: "Apple Inc.",
                sector: "Technology",
                tier: "ACE",
                price: 339.27,
                change_pct: 1.24,
                market_cap: null,
              } as KaiHomeRenaissanceItem,
            ]}
          />
        </div>,
      );

      expect(container.textContent).toContain("$410,018.75");
      expect(container.textContent).toContain("$72,053");
      expect(container.textContent).toContain("$339.27");
      expect(container.textContent).not.toContain("₹");
      expect(container.textContent).not.toContain("Cap unavailable");
      unmount();

      // An Indian portfolio keeps its native INR currency cleanly
      expect(
        resolvePortfolioCurrency({
          holdings: [{ currency: "INR" }],
        }),
      ).toBe("INR");
      const inrView = render(
        <PortfolioValueCard
          value={125000}
          invested={100000}
          cash={25000}
          currency="INR"
          sourceLabel="Statement"
          period="Dec 13, 2026"
        />,
      );
      expect(inrView.container.textContent).toContain("₹1,25,000.00");
      inrView.unmount();

      // Hotlink-blocked ChartMill thumbnails are filtered cleanly
      expect(marketNewsImageUrl("https://www.chartmill.com/news/nvda.webp")).toBeNull();
      expect(marketNewsImageUrl("https://cdn.example.com/news/nvda.jpg")).toBe(
        "https://cdn.example.com/news/nvda.jpg",
      );
    } finally {
      resetMarketCurrency();
    }
  });
});
