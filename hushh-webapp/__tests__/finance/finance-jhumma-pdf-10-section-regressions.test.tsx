// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { resolveBottomNavActiveKey } from "@/lib/navigation/app-bottom-nav";
import { ROUTES } from "@/lib/navigation/routes";
import { isSampleOrDemoPortfolio } from "@/lib/finance/market-region";
import { formatMarketQuoteTime } from "@/lib/finance/market-quote-time";
import { SectorRotationChart } from "@/components/finance/cards/sector-rotation-chart";
import { PortfolioReviewSummary } from "@/components/finance/cards/portfolio-review-summary";
import { repricePortfolioWithLiveQuotes } from "@/lib/finance/use-portfolio-live-quotes";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { overviewFacts, portfolioImportLabel } from "@/components/finance/views/portfolio-display-facts";
import { inferPortfolioBehaviorPersona } from "@/lib/finance/investing-persona";
import { formatAdvisorNumericFee, rankAdvisorsWithScores } from "@/lib/advisor-review/persona-ranking";
import { formatChatTimeSeparator } from "@/lib/agent/chat-time-separators";
import type { PortfolioData } from "@/components/finance/types/portfolio";

describe("Finance 10-section QA report regressions", () => {
  it("Section 2.2: does not select Dashboard in bottom nav while Finance is open", () => {
    expect(resolveBottomNavActiveKey(ROUTES.KAI_HOME, "investor")).toBe("finance");
    expect(resolveBottomNavActiveKey(ROUTES.KAI_ANALYSIS, "investor")).toBe("finance");
    expect(resolveBottomNavActiveKey("/one/finance", "one")).toBe("finance");
    expect(resolveBottomNavActiveKey(ROUTES.ONE_HOME, "one")).toBe("dashboard");
  });

  it("Section 2.4 & 5.3: demo portfolio template carries USD currency, post-split AMZN, demo flag, and 100.0% allocation", () => {
    const templatePath = path.join(process.cwd(), "public/demo-mode/portfolio-template.json");
    const raw = JSON.parse(fs.readFileSync(templatePath, "utf8")) as PortfolioData;
    expect(isSampleOrDemoPortfolio(raw)).toBe(true);
    expect(raw.account_info?.currency).toBe("USD");

    const amzn = raw.holdings?.find((h) => h.symbol === "AMZN");
    expect(amzn).toBeTruthy();
    expect(amzn!.quantity).toBeGreaterThanOrEqual(500);
    expect(amzn!.price).toBeLessThan(500);

    const symbols = new Set((raw.holdings ?? []).map((h) => h.symbol));
    expect(symbols.has("FAII")).toBe(false);
    expect(symbols.has("PSXP")).toBe(false);

    const alloc = raw.asset_allocation!;
    expect((alloc.cash_pct ?? 0) + (alloc.equities_pct ?? 0)).toBeCloseTo(100, 1);
  });

  it("Section 2.6 & 2.7: writes calendar date on stale quotes and never says 'today' for past sector sessions", () => {
    const staleQuote = formatMarketQuoteTime("2026-12-24T12:00:00Z", {
      now: new Date("2026-12-27T12:00:00Z"),
    });
    expect(staleQuote).toMatch(/Dec 24/i);

    render(
      <SectorRotationChart
        rows={[
          {
            sector: "Technology",
            symbol: "XLK",
            change_pct: 1.42,
            change_1w_pct: 2.1,
            period_start_1d: "2026-12-23",
            period_start_1w: "2026-12-17",
            period_end: "2026-12-24",
            basis: "Sector ETF return",
          },
          {
            sector: "Energy",
            symbol: "XLE",
            change_pct: -0.84,
            change_1w_pct: -1.2,
            period_start_1d: "2026-12-23",
            period_start_1w: "2026-12-17",
            period_end: "2026-12-24",
            basis: "Sector ETF return",
          },
        ]}
      />,
    );
    expect(screen.getByText(/Sector moves \(Dec 24\)/i)).toBeTruthy();
    expect(screen.queryByText(/What moved today/i)).toBeNull();
    expect(screen.getByTestId("sector-rotation-plain-summary").textContent).toMatch(/^On Dec 24,/);
  });

  it("Section 4.2 & 6.3: Review summary shows Careful (not conservative) and distinguishes non-cash holdings + cash", () => {
    render(
      <PortfolioReviewSummary
        totalValue="$1,728,836.92"
        unrealizedGainLoss="+$16,126.09"
        holdingCount={20}
        nonCashHoldingCount={19}
        hasCashPosition
        riskBucket="conservative"
        cashBalance="$900,226.92"
      />,
    );
    expect(screen.getByText("19 + cash")).toBeTruthy();
    expect(screen.getByText("Careful")).toBeTruthy();
    expect(screen.queryByText(/conservative/i)).toBeNull();
  });

  it("Section 5.2, 5.3, 5.4 & 6.2: guards split anomalies, keeps Invested + Cash = Total, preserves Sample badge, and omits bonds when none held", () => {
    const portfolio: PortfolioData = {
      account_info: { currency: "USD", brokerage: "Sample Brokerage", is_demo: true },
      total_value: 192_822.4,
      cash_balance: 100_000,
      holdings: [
        {
          symbol: "CASH",
          name: "Sweep Cash",
          quantity: 100_000,
          price: 1,
          market_value: 100_000,
          is_cash_equivalent: true,
          asset_type: "Cash",
        },
        {
          symbol: "AMZN",
          name: "Amazon.com Inc.",
          quantity: 30,
          price: 3094.08,
          market_value: 92_822.4,
          cost_basis: 101_830.9,
          asset_type: "Equities",
        },
      ],
    };

    // Unadjusted 20:1 split quote ($218 vs $3094) must be ignored instead of creating a fake -93% crash.
    const repriced = repricePortfolioWithLiveQuotes(portfolio, {
      AMZN: {
        symbol: "AMZN",
        price: 218.5,
        changePct: 0.4,
        quotedAt: "2026-12-27T12:00:00Z",
        source: "public_market_quotes",
        stale: false,
        delayed: false,
      },
    });
    expect(repriced.livePricedCount).toBe(0);
    expect(repriced.isFullyLive).toBe(false);
    expect(repriced.portfolio.total_value).toBeCloseTo(192_822.4, 2);

    const model = mapPortfolioToDashboardViewModel(portfolio);
    const facts = overviewFacts(model, portfolio);
    expect((facts.invested ?? 0) + (facts.cash ?? 0)).toBeCloseTo(model.hero.totalValue, 2);
    expect(facts.costBasis).toBeCloseTo(101_830.9, 2);
    expect(portfolioImportLabel("statement", [], null, portfolio)).toBe("Sample");

    const persona = inferPortfolioBehaviorPersona(model);
    expect(persona?.summary).toContain("% cash");
    expect(persona?.summary).not.toContain("bonds");
  });

  it("Section 7.1 & 7.2: deterministic advisor ranking returns score/rank and labels estimated Form ADV fees honestly", () => {
    const advisors = [
      {
        userId: "a1",
        personRef: "11111111-1111-4111-8111-111111111111",
        name: "Marcus Sterling, CFP",
        firmName: "Sterling Wealth",
        verified: true,
        ready: true,
        certifications: ["CFP"],
        servicesOffered: ["Tax Planning", "Estate Planning"],
        bio: "Tax-aware estate and retirement planning.",
      },
      {
        userId: "a2",
        personRef: "22222222-2222-4222-8222-222222222222",
        name: "Priya Nair, ChFC",
        firmName: "Horizon Cross-Border RIA",
        verified: true,
        ready: true,
        certifications: ["ChFC"],
        servicesOffered: ["Retirement Planning", "Cross-Border Tax"],
        bio: "Cross-border long-horizon tax optimization.",
      },
    ];
    const rankedFirst = rankAdvisorsWithScores(advisors, null);
    const rankedReversed = rankAdvisorsWithScores([...advisors].reverse(), null);
    expect(rankedFirst.map((r) => r.advisor.name)).toEqual(rankedReversed.map((r) => r.advisor.name));
    expect(rankedFirst[0]?.rank).toBe(1);
    expect(rankedFirst[0]?.score).toBeGreaterThan(0);

    const fee = formatAdvisorNumericFee(advisors[0]!);
    expect(fee).not.toMatch(/Est\.\s*0\.85%/i);
    expect(fee).toMatch(/not published|confirm/i);
  });

  it("Section 9.6c: default chat time separator includes explicit AM/PM", () => {
    const sep = formatChatTimeSeparator(
      new Date("2026-12-27T15:05:00Z").getTime(),
      new Date("2026-12-27T16:00:00Z").getTime(),
    );
    expect(sep.text).toMatch(/\b(AM|PM)\b/i);
  });
});
