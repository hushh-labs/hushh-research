import { describe, expect, it } from "vitest";
import { resolveEquitySector } from "@/lib/finance/sector-classification";
import { derivePortfolioRiskBucket } from "@/lib/finance/portfolio-risk";
import { buildHoldingPlainVerdict } from "@/lib/finance/holding-verdict";
import { connectionAvatarInitials } from "@/components/connections/connection-person-avatar";
import { overviewFacts } from "@/components/finance/views/portfolio-display-facts";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { sinceBought } from "@/lib/finance/portfolio-performance";
import { localCompanyMark, matchesLocalCompanyMark } from "@/lib/finance/company-mark";
import type { PortfolioData } from "@/components/finance/types/portfolio";
import type { HoldingMobileCardViewModel } from "@/components/finance/holdings/holding-mobile-card";

describe("Issue #10926 Finance P0 fixes", () => {
  it("classifies Carnival Corp (CCL) under Consumer Discretionary even when source tags it Utilities", () => {
    expect(
      resolveEquitySector({
        symbol: "CCL",
        name: "Carnival Corporation",
        holdingSector: "Utilities",
      }),
    ).toBe("Consumer Discretionary");
    expect(
      resolveEquitySector({
        symbol: "SPY",
        name: "SPDR S&P 500 ETF Trust",
        holdingSector: "Financials",
      }),
    ).toBe("Broad Market ETF");
  });

  it("classifies aggressive 30-stock growth, 52-stock equity, and 6-dividend conservative portfolios accurately", () => {
    const aggressiveGrowth = Array.from({ length: 30 }, (_, idx) => ({
      symbol: idx % 3 === 0 ? "TSLA" : idx % 3 === 1 ? "NVDA" : "META",
      name: "Growth Stock",
      market_value: 39_000,
      sector: "Technology",
      asset_type: "equity",
    }));
    expect(derivePortfolioRiskBucket(aggressiveGrowth)).toBe("aggressive");

    const fiftyTwoEquities = Array.from({ length: 52 }, (_, idx) => ({
      symbol: idx === 0 ? "CCL" : idx % 2 === 0 ? "GOOGL" : "MSFT",
      name: "Equity Holding",
      market_value: 17_500,
      asset_type: "equity",
    }));
    expect(derivePortfolioRiskBucket(fiftyTwoEquities)).not.toBe("conservative");

    const sixDividendConservative = [
      { symbol: "KO", name: "Coca-Cola", market_value: 10_000, sector: "Consumer Staples" },
      { symbol: "JNJ", name: "Johnson & Johnson", market_value: 10_000, sector: "Health Care" },
      { symbol: "PG", name: "Procter & Gamble", market_value: 10_000, sector: "Consumer Staples" },
      { symbol: "VZ", name: "Verizon Communications", market_value: 10_000, sector: "Communication Services" },
      { symbol: "T", name: "AT&T Inc.", market_value: 10_000, sector: "Communication Services" },
      { symbol: "DUK", name: "Duke Energy", market_value: 10_348.5, sector: "Utilities" },
    ];
    expect(derivePortfolioRiskBucket(sixDividendConservative)).toBe("conservative");
  });

  it("produces plain-English verdicts and proactive advisor prompts on losing holdings (Meta, Tesla) and ETFs (SPY)", () => {
    const metaHolding: HoldingMobileCardViewModel = {
      id: "meta",
      symbol: "META",
      name: "Meta Platforms, Inc.",
      shares: 100,
      currentPrice: 343.51,
      averagePrice: 416.01,
      marketValue: 34_351,
      costBasis: 41_601,
      gainLossValue: -7_250,
      gainLossPct: -17.43,
      portfolioWeightPct: 8.4,
      sector: "Communication Services",
      isCash: false,
      pendingDelete: false,
      currency: "USD",
      valuationKind: "statement",
    };
    const recommendation = /\b(buy|hold|sell|trim|add|reduce)\b/i;
    const metaVerdict = buildHoldingPlainVerdict(metaHolding);
    // No saved analysis: facts and a next step, never a threshold-made recommendation.
    expect(metaVerdict.action).toBe("UNANALYZED");
    expect(metaVerdict.label).toBe("No analysis yet");
    expect(metaVerdict.tone).toBe("neutral");
    for (const text of [metaVerdict.label, metaVerdict.headline, metaVerdict.reason, metaVerdict.whatToWatch]) {
      expect(text).not.toMatch(recommendation);
    }
    expect(metaVerdict.reason).toContain("down 17.4%");
    expect(metaVerdict.reason).toContain("8.4% of your portfolio");
    expect(metaVerdict.whatToWatch).toContain("Run the full analysis");
    expect(metaVerdict.needsAdvisorReview).toBe(true);
    expect(metaVerdict.advisorPrompt).toContain("17.4%");

    const tslaHolding: HoldingMobileCardViewModel = {
      ...metaHolding,
      id: "tsla",
      symbol: "TSLA",
      name: "Tesla, Inc.",
      marketValue: 56_365,
      costBasis: 155_000,
      gainLossValue: -98_635,
      gainLossPct: -63.64,
      portfolioWeightPct: 12.1,
    };
    const tslaVerdict = buildHoldingPlainVerdict(tslaHolding);
    expect(tslaVerdict.action).toBe("UNANALYZED");
    expect(tslaVerdict.headline).not.toMatch(recommendation);
    expect(tslaVerdict.needsAdvisorReview).toBe(true);
    // The saved analysis decides, even when fixed loss thresholds would disagree.
    const analysed = buildHoldingPlainVerdict(tslaHolding, { decision: "buy", summary: "Analysis summary." });
    expect(analysed).toMatchObject({ action: "BUY", label: "BUY", reason: "Analysis summary." });
    expect(buildHoldingPlainVerdict(tslaHolding, { decision: "HOLD" }).label).toBe("HOLD");
    expect(buildHoldingPlainVerdict(tslaHolding, { decision: "sell" }).label).toBe("SELL");

    const spyHolding: HoldingMobileCardViewModel = {
      ...metaHolding,
      id: "spy",
      symbol: "SPY",
      name: "SPDR S&P 500 ETF Trust",
      marketValue: 40_134.37,
      costBasis: 36_000,
      gainLossValue: 4_134.37,
      gainLossPct: 11.48,
      portfolioWeightPct: 10.0,
    };
    const spyVerdict = buildHoldingPlainVerdict(spyHolding);
    expect(spyVerdict.isEtf).toBe(true);
    expect(spyVerdict.action).toBe("UNANALYZED");
  });

  it("strips professional credentials from advisor avatar initials (Elena Vance, CFA -> EV)", () => {
    expect(connectionAvatarInitials("Elena Vance, CFA")).toBe("EV");
    expect(connectionAvatarInitials("Marcus Sterling, CFP")).toBe("MS");
    expect(connectionAvatarInitials("Priya Nair, ChFC")).toBe("PN");
    expect(connectionAvatarInitials("Andrew Garrett Kirkland")).toBe("AK");
  });

  it("keeps Invested + Cash equal to total while exposing Cost basis separately and syncing gain with sinceBought", () => {
    const portfolio: PortfolioData = {
      total_value: 910_356.12,
      cash_balance: 41_379.82,
      account_summary: {
        beginning_value: 894_924.09,
        ending_value: 910_356.12,
        change_in_value: 15_432.03,
        cash_balance: 41_379.82,
      },
      holdings: [
        {
          symbol: "GOOGL",
          name: "Alphabet Inc.",
          quantity: 1000,
          price: 462.08,
          market_value: 462_079.66,
          cost_basis: 444_929.9,
          unrealized_gain_loss: 17_149.76,
          unrealized_gain_loss_pct: 3.85,
        },
        {
          symbol: "MSFT",
          name: "Microsoft Corp.",
          quantity: 1000,
          price: 400,
          market_value: 400_000,
          cost_basis: 400_000,
          unrealized_gain_loss: 0,
          unrealized_gain_loss_pct: 0,
        },
      ],
    };
    const model = mapPortfolioToDashboardViewModel(portfolio);
    const facts = overviewFacts(model, portfolio);
    const bought = sinceBought(model.canonicalModel.positions);
    expect(facts.invested).toBeCloseTo(862_079.66, 2);
    expect(facts.costBasis).toBeCloseTo(844_929.9, 2);
    expect(facts.investedLabel).toBe("Invested");
    expect((facts.invested ?? 0) + (facts.cash ?? 0) + (facts.unitemizedBalance ?? 0)).toBeCloseTo(
      910_356.12,
      2,
    );
    expect(facts.change).toBeCloseTo(bought!.gain, 2);
    expect(facts.changePct).toBeCloseTo(bought!.pct!, 2);
    expect(facts.unitemizedBalance).toBeCloseTo(6_896.64, 2);
  });

  it("provides a local SPDR mark for SPY so ETF avatars never render blank white", () => {
    expect(localCompanyMark("SPY")).toBe("/brand/holdings/spdr.svg");
    expect(matchesLocalCompanyMark("SPY", "SPDR S&P 500 ETF Trust")).toBe(true);
  });

  it("routes equity logos through the first-party Hub logo proxy and caches company facts per symbol", async () => {
    const { getCompanyLogoUrl } = await import("@/components/finance/shared/symbol-avatar");
    const { readKaiCompanyFacts } = await import("@/lib/services/finance-company-facts-read");

    const logoUrl = getCompanyLogoUrl({ symbol: "AAPL" });
    expect(logoUrl).toBe("/api/market/logo/AAPL.png");
    expect(logoUrl).not.toContain("financialmodelingprep.com");
    expect(getCompanyLogoUrl({ symbol: "BRK.B" })).toBe("/api/market/logo/BRK.B.png");

    const allFacts: Record<string, { symbol: string; market_cap: number; pe_ratio: number }> = {
      AAPL: { symbol: "AAPL", market_cap: 3_500_000_000_000, pe_ratio: 31.4 },
      MSFT: { symbol: "MSFT", market_cap: 3_200_000_000_000, pe_ratio: 34.1 },
      NVDA: { symbol: "NVDA", market_cap: 3_400_000_000_000, pe_ratio: 44.2 },
    };
    const requestedPaths: string[] = [];
    const fakeRequest = async (path: string) => {
      requestedPaths.push(path);
      const url = new URL(path, "https://one.hussh.si");
      const syms = (url.searchParams.get("symbols") ?? "").split(",").filter(Boolean);
      const subset = Object.fromEntries(syms.map((s) => [s, allFacts[s]]).filter(([, v]) => Boolean(v)));
      return new Response(
        JSON.stringify({ facts: subset }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const first = await readKaiCompanyFacts(
      { userId: "user-wave1", symbols: ["AAPL", "MSFT"] },
      "tok",
      fakeRequest,
    );
    expect(first.AAPL?.pe_ratio).toBe(31.4);
    expect(requestedPaths).toHaveLength(1);
    expect(requestedPaths[0]).toContain("symbols=AAPL%2CMSFT");

    // Second call with 2 cached + 1 new symbol fetches ONLY the uncached symbol (NVDA).
    const second = await readKaiCompanyFacts(
      { userId: "user-wave1", symbols: ["AAPL", "MSFT", "NVDA"] },
      "tok",
      fakeRequest,
    );
    expect(second.AAPL?.pe_ratio).toBe(31.4);
    expect(second.NVDA?.pe_ratio).toBe(44.2);
    expect(requestedPaths).toHaveLength(2);
    expect(requestedPaths[1]).toContain("symbols=NVDA");
    expect(requestedPaths[1]).not.toContain("AAPL");
  });
});
