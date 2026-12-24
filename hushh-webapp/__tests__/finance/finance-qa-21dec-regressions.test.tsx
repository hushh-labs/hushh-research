import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  buildMoneyOneThingToKnow,
  FinanceMoneySummaryCard,
} from "@/components/finance/cards/finance-money-summary-card";
import { PriceHistoryChart } from "@/components/finance/charts/price-history-chart";
import { buildHoldingPlainVerdict } from "@/lib/finance/holding-verdict";
import {
  repriceHoldingWithLiveQuote,
  repricePortfolioWithLiveQuotes,
} from "@/lib/finance/use-portfolio-live-quotes";
import { pickPreferredMarketSnapshot } from "@/lib/finance/market-snapshot";
import { toInvestorDecisionLabel } from "@/lib/copy/investor-language";
import { localCompanyMark, matchesLocalCompanyMark } from "@/lib/finance/company-mark";
import {
  buildAdvisorPersonaFitLine,
  formatAdvisorRatingState,
  rankAdvisorsForPersona,
} from "@/lib/advisor-review/persona-ranking";
import type { PortfolioData } from "@/components/finance/types/portfolio";
import type { HoldingMobileCardViewModel } from "@/components/finance/holdings/holding-mobile-card";

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ userId: "owner-52" }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: true,
    vaultKey: "vk-52",
    vaultOwnerToken: "vt-52",
  }),
}));

vi.mock("@/lib/services/public-stock-quote", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/public-stock-quote")>();
  return {
    ...actual,
    loadPublicStockQuotesBatch: vi.fn().mockResolvedValue({}),
  };
});

function build52HoldingOct31Portfolio(): PortfolioData {
  const core: NonNullable<PortfolioData["holdings"]> = [
    {
      symbol: "TSLA",
      name: "TESLA INC",
      quantity: 30,
      price: 112.73,
      market_value: 3381.9,
      cost_basis: 4226.4,
      unrealized_gain_loss: -844.5,
      unrealized_gain_loss_pct: -19.98,
      sector: "Consumer Discretionary",
      asset_type: "equity",
    },
    {
      symbol: "META",
      name: "META PLATFORMS INC",
      quantity: 100,
      price: 343.51,
      market_value: 34351,
      cost_basis: 41601,
      unrealized_gain_loss: -7250,
      unrealized_gain_loss_pct: -17.43,
      sector: "Communication Services",
      asset_type: "equity",
    },
    {
      symbol: "GOOGL",
      name: "ALPHABET INC",
      quantity: 120,
      price: 175,
      market_value: 21000,
      cost_basis: 14403.29,
      unrealized_gain_loss: 6596.71,
      unrealized_gain_loss_pct: 45.8,
      sector: "Communication Services",
      asset_type: "equity",
    },
    {
      symbol: "SPY",
      name: "SPDR S&P 500 ETF TRUST",
      quantity: 100,
      price: 508.03,
      market_value: 50803,
      cost_basis: 42000,
      unrealized_gain_loss: 8803,
      unrealized_gain_loss_pct: 20.96,
      asset_type: "etf",
    },
    {
      symbol: "QQQ",
      name: "INVESCO QQQ TRUST",
      quantity: 80,
      price: 420,
      market_value: 33600,
      cost_basis: 28000,
      unrealized_gain_loss: 5600,
      unrealized_gain_loss_pct: 20,
      asset_type: "etf",
    },
    {
      symbol: "SPAXX",
      name: "FIDELITY MONEY MARKET",
      quantity: 41379.82,
      price: 1,
      market_value: 41379.82,
      cost_basis: 41379.82,
      is_cash_equivalent: true,
      asset_type: "cash",
    },
  ];
  for (let i = 0; i < 46; i += 1) {
    core.push({
      symbol: `EQ${i + 1}`,
      name: `EQUITY ${i + 1} CORP`,
      quantity: 100,
      price: 150,
      market_value: 15000,
      cost_basis: 13500,
      unrealized_gain_loss: 1500,
      unrealized_gain_loss_pct: 11.11,
      sector: "Financials",
      asset_type: "equity",
    });
  }
  return {
    account_info: {
      currency: "USD",
      statement_period_end: "2026-10-31",
    },
    account_summary: {
      ending_value: 874515.72,
      cash_balance: 41379.82,
    },
    holdings: core,
    total_value: 874515.72,
    cash_balance: 41379.82,
  };
}

describe("21 Dec 2026 Finance QA regressions (#10926)", () => {
  it("N1 + N13: live repricing replaces stale Oct 31 prices/P&L and preserves statement metadata", () => {
    const portfolio = build52HoldingOct31Portfolio();
    expect(portfolio.holdings).toHaveLength(52);

    const repriced = repricePortfolioWithLiveQuotes(portfolio, {
      TSLA: {
        symbol: "TSLA",
        price: 393.33,
        changePct: 1.2,
        quotedAt: "2026-12-21T15:00:00Z",
        source: "public_quote",
        stale: false,
        delayed: false,
      },
      META: {
        symbol: "META",
        price: 712.46,
        changePct: 3.4,
        quotedAt: "2026-12-21T15:00:00Z",
        source: "public_quote",
        stale: false,
        delayed: false,
      },
      GOOGL: {
        symbol: "GOOGL",
        price: 116.58,
        changePct: -2.87,
        quotedAt: "2026-12-21T15:00:00Z",
        source: "public_quote",
        stale: false,
        delayed: false,
      },
      SPY: {
        symbol: "SPY",
        price: 727.34,
        changePct: 1.47,
        quotedAt: "2026-12-21T15:00:00Z",
        source: "public_quote",
        stale: false,
        delayed: false,
      },
    });

    expect(repriced.hasLivePricing).toBe(true);
    expect(repriced.livePricedCount).toBe(4);
    const tsla = repriced.portfolio.holdings?.find((h) => h.symbol === "TSLA");
    const meta = repriced.portfolio.holdings?.find((h) => h.symbol === "META");
    const googl = repriced.portfolio.holdings?.find((h) => h.symbol === "GOOGL");
    const spy = repriced.portfolio.holdings?.find((h) => h.symbol === "SPY");
    const eq1 = repriced.portfolio.holdings?.find((h) => h.symbol === "EQ1");

    expect(tsla?.price).toBeCloseTo(393.33, 2);
    expect(tsla?.unrealized_gain_loss_pct).toBeCloseTo(179.2, 1);
    expect(tsla?.price_basis).toBe("live");
    expect(tsla?.statement_price).toBeCloseTo(112.73, 2);
    expect(tsla?.statement_unrealized_gain_loss_pct).toBeCloseTo(-19.98, 2);

    expect(meta?.price).toBeCloseTo(712.46, 2);
    expect(meta?.unrealized_gain_loss_pct).toBeCloseTo(71.26, 1);
    expect(meta?.price_basis).toBe("live");

    expect(googl?.unrealized_gain_loss_pct).toBeLessThan(0);
    expect(spy?.price).toBeCloseTo(727.34, 2);
    expect(eq1?.price_basis).toBe("statement");
  });

  it("N3: TSLA live verdict never claims it needs to recover above average cost or triggers losing advisor banner", () => {
    const tslaHolding: HoldingMobileCardViewModel = {
      id: "tsla-1",
      symbol: "TSLA",
      name: "TESLA INC",
      currency: "USD",
      marketValue: 3381.9,
      shares: 30,
      gainLossValue: -844.5,
      gainLossPct: -19.98,
      averagePrice: 140.88,
      currentPrice: 112.73,
      costBasis: 4226.4,
      portfolioWeightPct: 1.3,
      sector: "Consumer Discretionary",
      isCash: false,
      pendingDelete: false,
    };

    const verdict = buildHoldingPlainVerdict(
      tslaHolding,
      {
        decision: "reduce",
        summary: "Your TSLA position is down 19.98% below your average cost.",
      },
      { price: 393.33, date: "2026-12-21T15:00:00Z", isLive: true },
    );

    expect(verdict.usingLivePrice).toBe(true);
    expect(verdict.liveGainLossPct).toBeCloseTo(179.2, 1);
    expect(verdict.needsAdvisorReview).toBe(false);
    expect(verdict.headline).not.toMatch(/trim/i);
    expect(verdict.whatToWatch).not.toMatch(/recovers above your average cost/i);
    expect(verdict.reason).toContain("+179.2%");
  });

  it("N4: FinanceMoneySummaryCard answers total value, gain/loss, and one thing to know", () => {
    const portfolio = build52HoldingOct31Portfolio();
    const oneThing = buildMoneyOneThingToKnow(portfolio, "USD");
    expect(oneThing).toMatch(/^One thing to know:/);

    render(<FinanceMoneySummaryCard portfolioOverride={portfolio} />);
    expect(screen.getByTestId("finance-home-money-summary")).toBeInTheDocument();
    expect(screen.getByTestId("finance-home-total-value")).toBeInTheDocument();
    expect(screen.getByTestId("finance-home-gain-loss")).toBeInTheDocument();
    expect(screen.getByTestId("finance-home-one-thing")).toHaveTextContent("One thing to know:");
    expect(screen.getByTestId("finance-home-open-portfolio")).toBeInTheDocument();
  });

  it("N5 + N11: PriceHistoryChart aligns 1D change % to official previous close and shows decision badge", () => {
    render(
      <PriceHistoryChart
        label="SPY price history"
        currency="USD"
        isLive
        officialDayChangePct={1.55}
        decision={{ action: "Buy", detail: "Broad US equity core holding." }}
        data={[
          { date: "2026-12-18", value: 716.82 },
          { date: "2026-12-21", value: 727.93 },
        ]}
        intradayData={[
          { date: "2026-12-21T14:30:00Z", value: 716.4 },
          { date: "2026-12-21T15:00:00Z", value: 727.93 },
        ]}
      />,
    );

    expect(screen.getByTestId("price-history-delta")).toHaveTextContent("+1.55%");
    expect(screen.getByTestId("price-chart-decision-badge")).toHaveTextContent("Buy");
    expect(screen.getByTestId("price-chart-decision-detail")).toHaveTextContent(
      "Broad US equity core holding.",
    );
  });

  it("N10: Advisors show honest SEC/FINRA verification status and distinct per-advisor persona fit text", () => {
    const marcus = {
      name: "Marcus Sterling, CFP",
      firmName: "Sterling Wealth Fiduciary",
      certifications: ["CFP"],
      servicesOffered: ["Tax-Aware Rebalancing", "Estate Planning"],
      feeSummary: "0.85%-1.10% AUM or $2,500 flat (Form ADV)",
      locality: "San Francisco, CA",
      rating: null,
      reviewCount: 0,
    };
    const elena = {
      name: "Elena Vance, CFA",
      firmName: "Vance Capital Advisors",
      certifications: ["CFA"],
      servicesOffered: ["Equity Concentration", "Portfolio Construction"],
      feeSummary: "0.75%-1.00% AUM (Form ADV)",
      locality: "New York, NY",
      rating: null,
      reviewCount: 0,
    };

    const marcusFit = buildAdvisorPersonaFitLine(marcus, "careful", { losingCount: 2 });
    const elenaFit = buildAdvisorPersonaFitLine(elena, "careful", { losingCount: 2 });
    expect(marcusFit).not.toBe(elenaFit);
    expect(marcusFit).toContain("CFP");
    expect(elenaFit).toContain("CFA");

    expect(formatAdvisorRatingState(marcus)).toBe("SEC/FINRA verified · No client reviews yet");
    expect(formatAdvisorRatingState({ rating: 4.9, reviewCount: 12 })).toBe("★ 4.9 (12 reviews)");
  });

  it("N12: QQQ maps to crisp local SVG mark so it never renders a blank white circle", () => {
    expect(localCompanyMark("QQQ")).toBe("/brand/holdings/qqq.svg");
    expect(localCompanyMark("QQQM")).toBe("/brand/holdings/qqq.svg");
    expect(matchesLocalCompanyMark("QQQ", "INVESCO QQQ TRUST")).toBe(true);
    const single = repriceHoldingWithLiveQuote(
      {
        symbol: "QQQ",
        name: "INVESCO QQQ TRUST",
        quantity: 10,
        price: 420,
        market_value: 4200,
      },
      null,
    );
    expect(single.price_basis).toBe("statement");
  });

  it("N5 + R26: live public quote supersedes saved analysis snapshot and verdict copy avoids jargon", () => {
    const unified = pickPreferredMarketSnapshot(
      {
        ticker: "SPY",
        last_price: 727.93,
        change_pct: 1.55,
        observed_at: "2026-12-21T15:33:00Z",
        source: "decision_payload.market_snapshot",
      },
      {
        ticker: "SPY",
        last_price: 727.34,
        change_pct: 1.47,
        observed_at: "2026-12-18T22:27:00Z",
        source: "public_market_quotes",
      },
      "SPY",
    );
    expect(unified?.last_price).toBe(727.34);
    expect(unified?.change_pct).toBe(1.47);

    const sellLabel = toInvestorDecisionLabel("reduce", true);
    expect(sellLabel.label).toBe("SELL");
    expect(sellLabel.guidance.toLowerCase()).not.toContain("trim");
    expect(sellLabel.guidance).not.toContain("\u2014");

    const sanitized = buildHoldingPlainVerdict(
      {
        id: "meta-jargon",
        symbol: "META",
        name: "Meta Platforms",
        shares: 100,
        averagePrice: 416.01,
        currentPrice: 343.51,
        marketValue: 34351,
        costBasis: 41601,
        gainLossValue: -7250,
        gainLossPct: -17.43,
        portfolioWeightPct: 3.8,
        sector: "Communication Services",
        currency: "USD",
        isCash: false,
      },
      {
        decision: "buy",
        summary: "The committee reached a high-conviction decision for staged adds.",
      },
      { price: 712.46, isLive: true },
    );
    expect(sanitized.reason.toLowerCase()).not.toContain("committee");
    expect(sanitized.reason.toLowerCase()).not.toContain("conviction");
    expect(sanitized.reason.toLowerCase()).not.toContain("staged adds");
  });

  it("N5 + R25: same-session fresh analysis timestamp wins to the penny and active RIAs outrank unregistered records", () => {
    const nowMs = Date.now();
    const tQuote = new Date(nowMs - 90_000).toISOString();
    const tAnalysis = new Date(nowMs - 30_000).toISOString();
    const sameWindow = pickPreferredMarketSnapshot(
      {
        ticker: "SPY",
        last_price: 732.19,
        change_pct: 0.66,
        observed_at: tQuote,
        source: "public_market_quotes",
      },
      {
        ticker: "SPY",
        last_price: 732.18,
        change_pct: 0.66,
        observed_at: tAnalysis,
        source: "decision_payload.market_snapshot",
      },
      "SPY",
    );
    expect(sameWindow?.last_price).toBe(732.18);

    const ranked = rankAdvisorsForPersona(
      [
        {
          personRef: "ref-andrew",
          name: "Andrew Stephen Williams",
          firmName: "Not Currently Registered",
          certifications: ["CFP"],
          servicesOffered: ["Tax-Aware Rebalancing", "Estate Planning"],
          feeSummary: "0.85%-1.10% AUM or $2,500 flat (Form ADV)",
          ready: true,
        },
        {
          personRef: "ref-marcus",
          name: "Marcus Sterling, CFP",
          firmName: "Sterling Wealth Fiduciary",
          certifications: ["CFP"],
          servicesOffered: ["Tax-Aware Rebalancing", "Estate Planning"],
          feeSummary: "0.85%-1.10% AUM or $2,500 flat (Form ADV)",
          ready: true,
        },
      ],
      "careful",
    );
    expect(ranked[0]?.name).toBe("Marcus Sterling, CFP");
  });
});
