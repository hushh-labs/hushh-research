import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AnalysisSummaryView } from "@/components/kai/views/analysis-summary-view";
import { OneMarketMovers } from "@/components/kai/cards/one-market-movers";
import { toInvestorDecisionLabel } from "@/lib/copy/investor-language";
import {
  getReviewSession,
  setReviewSession,
} from "@/lib/finance-sharing/portfolio-review-session";
import type { AnalysisHistoryEntry } from "@/lib/services/kai-history-service";

describe("Finance revamp regressions", () => {
  it("maps committee decisions to unambiguous BUY, HOLD, and SELL labels", () => {
    expect(toInvestorDecisionLabel("buy", false).label).toBe("BUY");
    expect(toInvestorDecisionLabel("hold", false).label).toBe("HOLD");
    expect(toInvestorDecisionLabel("hold", null).label).toBe("HOLD");
    expect(toInvestorDecisionLabel("hold", true).label).toBe("HOLD");
    expect(toInvestorDecisionLabel("reduce", true).label).toBe("SELL");
    expect(toInvestorDecisionLabel("sell", false).label).toBe("SELL");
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
          analyst_count: 22,
        },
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

    render(<AnalysisSummaryView entry={entry} embedded showHeader={false} />);

    // Clear BUY / HOLD / SELL call (never WATCH)
    expect(screen.getAllByText("HOLD").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("WATCH")).toBeNull();
    expect(screen.getByText("72% conviction")).toBeVisible();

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
    expect(screen.getByText("19.4x")).toBeVisible();
    expect(screen.getByText("Bull Case")).toBeVisible();
    expect(screen.getByText("Key Risks")).toBeVisible();
    expect(screen.getByText("Recommended Action Plan")).toBeVisible();
    expect(screen.getByText("What Would Change This Call")).toBeVisible();
    expect(screen.getByText("What to consider")).toBeVisible();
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

  it("preserves portfolio review session across browser tab visibility changes", () => {
    setReviewSession({ approval: { scope: "portfolio_review", sourceFence: "fence-1" } });
    expect(getReviewSession()?.approval.sourceFence).toBe("fence-1");

    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));

    expect(getReviewSession()?.approval.sourceFence).toBe("fence-1");

    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    setReviewSession(null);
  });
});
