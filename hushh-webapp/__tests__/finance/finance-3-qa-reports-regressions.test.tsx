import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import {
  classifyHoldingAssetBucket,
  classifyHoldingAssetLabel,
} from "@/lib/finance/asset-classification";
import { statementCurrencyCode, formatReviewMoney } from "@/lib/finance/import/review-currency";
import { projectSavedPortfolio } from "@/components/finance/views/portfolio-save-projection";
import {
  getInvestingPersona,
  inferPortfolioBehaviorPersona,
} from "@/lib/finance/investing-persona";
import {
  advisorMatchesCountry,
  formatAdvisorNumericFee,
  formatAdvisorRatingState,
} from "@/lib/advisor-review/persona-ranking";
import { StepProgressBar } from "@/components/app-ui/step-progress-bar";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { derivePortfolioRiskBucket } from "@/lib/finance/portfolio-risk";

describe("Finance 3 QA Reports End-to-End Frontend Regressions", () => {
  describe("canonical asset classification", () => {
    it("never classifies MCD as Fixed Income and keeps equities/ETFs out of Other", () => {
      expect(
        classifyHoldingAssetBucket({
          symbol: "MCD",
          name: "McDonald's Corp",
          asset_type: "Common Stock",
        }),
      ).toBe("equities");
      expect(classifyHoldingAssetLabel({ symbol: "MCD", name: "McDonald's Corp" })).toBe(
        "Equities",
      );
      expect(classifyHoldingAssetLabel({ symbol: "SPY", name: "SPDR S&P 500 ETF Trust" })).toBe(
        "Equities",
      );
      expect(classifyHoldingAssetLabel({ symbol: "NFLX", name: "Netflix Inc" })).toBe("Equities");
      expect(
        classifyHoldingAssetLabel({
          symbol: "BND",
          name: "Vanguard Total Bond Market ETF",
          asset_type: "Fixed Income",
        }),
      ).toBe("Fixed Income");
      expect(classifyHoldingAssetLabel({ symbol: "SPAXX", name: "Fidelity Government Money Market" })).toBe(
        "Cash",
      );
      expect(
        classifyHoldingAssetLabel({
          symbol: "",
          name: "Pending Dividends Receivable",
          asset_type: "Receivable",
        }),
      ).toBe("Receivables");
    });
  });

  describe("review currency ISO normalization", () => {
    it("normalizes common currency symbols to valid ISO 4217 codes", () => {
      expect(statementCurrencyCode("$")).toBe("USD");
      expect(statementCurrencyCode("₹")).toBe("INR");
      expect(statementCurrencyCode("€")).toBe("EUR");
      expect(statementCurrencyCode("£")).toBe("GBP");
      expect(statementCurrencyCode("usd")).toBe("USD");
      expect(formatReviewMoney(1250.5, "$")).toContain("1,250.50");
    });
  });

  describe("portfolio save projection truth", () => {
    it("preserves pending_receivables, securities_market_value, currency, and cash on save", () => {
      const projected = projectSavedPortfolio(
        {
          account_info: {
            brokerage_name: "Fidelity",
            account_type: "Individual Brokerage",
            currency: "USD",
          },
          account_summary: {
            ending_value: 250500,
            total_value: 250500,
            cash_balance: 5000,
            pending_receivables: 500,
            securities_market_value: 245000,
            declared_security_count: 52,
          },
          holdings: [],
        } as Parameters<typeof projectSavedPortfolio>[0],
        [
          {
            symbol: "AAPL",
            name: "Apple Inc.",
            quantity: 100,
            price: 200,
            market_value: 20000,
          },
        ],
      );

      const summary = projected.account_summary as Record<string, unknown>;
      expect(summary.pending_receivables).toBe(500);
      expect(summary.securities_market_value).toBe(245000);
      expect(summary.declared_security_count).toBe(52);
      expect(projected.cash_balance).toBe(5000);
      expect(projected.account_info?.currency).toBe("USD");
    });
  });

  describe("investing persona consistency", () => {
    it("resolves contradictory short_term + essentials + buy_more answers to mixed", () => {
      const persona = getInvestingPersona({
        investment_horizon: "short_term",
        loss_capacity: "essentials",
        drawdown_response: "buy_more",
      });
      expect(persona.kind).toBe("mixed");
    });

    it("aligns inferred portfolio behavior persona with canonical risk bucket", () => {
      const holdings = [
        { symbol: "NVDA", name: "NVIDIA Corp", quantity: 100, price: 450, market_value: 45000, asset_type: "Common Stock" },
        { symbol: "AAPL", name: "Apple Inc.", quantity: 200, price: 200, market_value: 40000, asset_type: "Common Stock" },
        { symbol: "MSFT", name: "Microsoft Corp", quantity: 30, price: 433.33, market_value: 13000, asset_type: "Common Stock" },
      ];
      const model = mapPortfolioToDashboardViewModel({
        total_value: 100000,
        cash_balance: 2000,
        holdings,
      });
      const expectedBucket = derivePortfolioRiskBucket(holdings, 2000);
      const inferred = inferPortfolioBehaviorPersona(model);
      expect(inferred).not.toBeNull();
      const expectedKind =
        expectedBucket === "conservative"
          ? "careful"
          : expectedBucket === "aggressive"
            ? "growth"
            : "balanced";
      expect(inferred?.kind).toBe(expectedKind);
    });
  });

  describe("advisor honesty and country matching", () => {
    it("never fabricates AUM percentages or SEC/FINRA claims when absent", () => {
      const fee = formatAdvisorNumericFee({ feeSummary: null, feeModel: "fee-only" });
      expect(fee).not.toMatch(/0\.85%|1\.10%|Est\./i);

      const rating = formatAdvisorRatingState({
        rating: null,
        reviewCount: 0,
        regulator: null,
        crd: null,
      });
      expect(rating).not.toMatch(/SEC|FINRA/i);
    });

    it("partitions India advisors from US advisors cleanly", () => {
      const indiaAdvisor = {
        locality: "Mumbai, Maharashtra, India",
        bio: "SEBI Registered Investment Adviser serving Mumbai and Bengaluru.",
        firmName: "Deccan Wealth SEBI RIA",
        regulator: "SEBI",
      };
      const usAdvisor = {
        locality: "Austin, TX, United States",
        bio: "SEC registered fiduciary advisor.",
        firmName: "Lone Star Advisory LLC",
        regulator: "SEC",
      };
      expect(advisorMatchesCountry(indiaAdvisor, "IN")).toBe(true);
      expect(advisorMatchesCountry(usAdvisor, "IN")).toBe(false);
      expect(advisorMatchesCountry(usAdvisor, "US")).toBe(true);
      expect(advisorMatchesCountry(indiaAdvisor, "US")).toBe(false);
    });
  });

  describe("step progress bar accessibility", () => {
    it("leaves no lingering progressbar in the accessibility tree when hidden", () => {
      render(<StepProgressBar visible={false} value={95} label="Loading portfolio" />);
      expect(screen.queryByRole("progressbar")).toBeNull();
    });
  });
});
