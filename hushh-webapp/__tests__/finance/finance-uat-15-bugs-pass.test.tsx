import fs from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, beforeEach } from "vitest";
import { PortfolioAllocationBreakdown } from "@/components/finance/charts/portfolio-allocation-breakdown";
import { allocateRoundedPercentages } from "@/lib/finance/allocation-rounding";
import { classifyHoldingAssetBucket, isCryptoHolding } from "@/lib/finance/asset-classification";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { resolveLocalPortfolioPosition } from "@/lib/finance/local-portfolio-position";
import { buildPortfolioDataModel } from "@/lib/a2ui/vault-finance-hydration";
import {
  deriveAgentTurnInvestorPersona,
  extractAgentTurnSavedStockVerdicts,
} from "@/lib/finance/plaid-vault/agent-turn-nws";
import { priceHistoryRanges } from "@/lib/finance/price-history";
import { projectFinance } from "@/lib/finance-sharing/contract";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import type { KaiFinancialResource } from "@/lib/finance/finance-financial-resource";
import type { PortfolioData } from "@/components/finance/types/portfolio";

describe("Finance UAT 15-Bug Regression Suite", () => {
  beforeEach(() => {
    CacheService.getInstance().clear();
  });

  it("BUG-01: resolveLocalPortfolioPosition reads active Plaid portfolio instead of stale Schwab statement cache", () => {
    const cache = CacheService.getInstance();
    cache.set(CACHE_KEYS.PORTFOLIO_DATA("u-plaid"), {
      holdings: [{ symbol: "NVDA", name: "NVIDIA", quantity: 240, price: 140, market_value: 33600 }],
      total_value: 33600,
    });
    cache.set(CACHE_KEYS.KAI_FINANCIAL_RESOURCE("u-plaid"), {
      activeSource: "plaid",
      activePortfolio: {
        holdings: [
          { symbol: "SBSI", name: "Southside Bancshares", quantity: 213, price: 28.7, market_value: 6113.1 },
          { symbol: "CASH", name: "USD Cash", quantity: 12345.68, price: 1, market_value: 12345.68, is_cash_equivalent: true },
        ],
        total_value: 18458.78,
      },
    });

    const sbsiPos = resolveLocalPortfolioPosition({
      userId: "u-plaid",
      isVaultUnlocked: true,
      symbol: "SBSI",
      livePrice: 28.73,
    });
    expect(sbsiPos).toMatchObject({ hasPortfolio: true, owned: true, shares: 213 });

    const nvdaPos = resolveLocalPortfolioPosition({
      userId: "u-plaid",
      isVaultUnlocked: true,
      symbol: "NVDA",
      livePrice: 142.12,
    });
    expect(nvdaPos).toEqual({ hasPortfolio: true, owned: false });
  });

  it("BUG-03: projectFinance preserves zero-fabrication null balanceChangePct without history and computes accurate delta when multi-date history exists", () => {
    const basePortfolio = {
      total_value: 24478.19,
      cash_balance: 12345.68,
      holdings: [
        {
          symbol: "SBSI",
          name: "Southside Bancshares",
          quantity: 213,
          price: 28.7,
          market_value: 6113.1,
          cost_basis: 6390,
          unrealized_gain_loss: -276.9,
          unrealized_gain_loss_pct: -4.33,
        },
        {
          symbol: "CAMYX",
          name: "Cambria Fund",
          quantity: 100,
          price: 60.1941,
          market_value: 6019.41,
          cost_basis: 5442.9,
          unrealized_gain_loss: 576.51,
          unrealized_gain_loss_pct: 10.59,
        },
        {
          symbol: "CASH",
          name: "U.S. Dollar",
          quantity: 12345.68,
          price: 1,
          market_value: 12345.68,
          is_cash_equivalent: true,
        },
      ],
    };
    const noHistoryProjection = projectFinance(
      mapPortfolioToDashboardViewModel({ ...basePortfolio, historical_values: [] }),
      { sections: ["allocation", "performance"], holdingSymbols: [], showAmounts: false, note: "" },
      { kind: "plaid", snapshotId: null },
    );
    expect(noHistoryProjection.performance?.balanceChangePct).toBeNull();

    const withHistoryProjection = projectFinance(
      mapPortfolioToDashboardViewModel({
        ...basePortfolio,
        historical_values: [
          { date: "2026-12-01", value: 23800 },
          { date: "2026-12-28", value: 24478.19 },
        ],
      }),
      { sections: ["allocation", "performance"], holdingSymbols: [], showAmounts: false, note: "" },
      { kind: "plaid", snapshotId: null },
    );
    expect(withHistoryProjection.performance?.balanceChangePct).toBeCloseTo(2.85, 1);
  });

  it("BUG-04: One Chat Portfolio performance sub-card compares Cost basis against Invested value (not cash-inclusive Total)", () => {
    const resource = {
      userId: "u-chat",
      activeSource: "plaid",
      activeStatementSnapshotId: null,
      statementSnapshots: [],
      availableSources: ["plaid"],
      financialDomain: {},
      plaidStatus: null,
      statementPortfolio: null,
      plaidPortfolio: null,
      freshness: null,
      hasFinancialData: true,
      holdingsCount: 2,
      holdings: [],
      audit: { cacheTier: "memory", refreshedAt: "2026-12-28T00:00:00Z", source: "test" },
      activePortfolio: {
        total_value: 24478.19,
        cash_balance: 12345.68,
        holdings: [
          {
            symbol: "SBSI",
            name: "Southside Bancshares",
            quantity: 213,
            price: 56.96,
            market_value: 12132.51,
            cost_basis: 11832.9,
            unrealized_gain_loss: 299.61,
            unrealized_gain_loss_pct: 2.53,
          },
          {
            symbol: "CASH",
            name: "Cash",
            quantity: 12345.68,
            price: 1,
            market_value: 12345.68,
            is_cash_equivalent: true,
          },
        ],
      },
    } as unknown as KaiFinancialResource;

    const model = buildPortfolioDataModel(resource, true);
    const pts = model.performancePoints as Array<{ label: string; value: number }>;
    expect(pts).toHaveLength(2);
    expect(pts[0]!.value).toBeCloseTo(11832.9, 2);
    expect(pts[1]!.value).toBeCloseTo(12132.51, 2);
    const pct = ((pts[1]!.value - pts[0]!.value) / pts[0]!.value) * 100;
    expect(pct).toBeCloseTo(2.53, 1);
  });

  it("BUG-06: deriveAgentTurnInvestorPersona reads nested profile.preferences and preserves Mixed preferences", () => {
    expect(
      deriveAgentTurnInvestorPersona({
        profile: {
          preferences: {
            investment_horizon: "short_term",
            drawdown_response: "reduce",
            loss_capacity: "essentials",
            risk_profile: "conservative",
          },
        },
      }),
    ).toBe("conservative");

    expect(
      deriveAgentTurnInvestorPersona({
        profile: {
          preferences: {
            investment_horizon: "long_term",
            drawdown_response: "buy_more",
            loss_capacity: "flexible",
            risk_profile: "aggressive",
          },
        },
      }),
    ).toBe("aggressive");

    expect(
      deriveAgentTurnInvestorPersona({
        profile: {
          preferences: {
            investment_horizon: "short_term",
            drawdown_response: "buy_more",
            loss_capacity: "essentials",
            risk_profile: "balanced",
          },
        },
      }),
    ).toBe("mixed");
  });

  it("BUG-10: largest-remainder allocation always sums to 100.0% and BTC/CUR:BTC classifies as Other", () => {
    const pcts = allocateRoundedPercentages([45.24, 3.94, 50.44, 0.38], 1);
    const total = Number(pcts.reduce((a, b) => a + b, 0).toFixed(1));
    expect(total).toBe(100.0);

    expect(isCryptoHolding({ symbol: "BTC", name: "Bitcoin" })).toBe(true);
    expect(isCryptoHolding({ symbol: "CUR:BTC", name: "Bitcoin" })).toBe(true);
    expect(classifyHoldingAssetBucket({ symbol: "BTC", name: "Bitcoin" })).toBe("other");
    expect(classifyHoldingAssetBucket({ symbol: "CURBTC", name: "Bitcoin" })).toBe("other");

    const model = mapPortfolioToDashboardViewModel({
      total_value: 20000,
      cash_balance: 10000,
      holdings: [
        { symbol: "SBSI", name: "Southside Bancshares", quantity: 100, price: 99, market_value: 9900 },
        { symbol: "BTC", name: "Bitcoin", quantity: 0.001, price: 100000, market_value: 100 },
        { symbol: "CASH", name: "USD", quantity: 10000, price: 1, market_value: 10000, is_cash_equivalent: true },
      ],
    });
    const btcPos = model.canonicalModel.positions.find((p) => p.displaySymbol === "BTC");
    expect(btcPos?.assetBucket).toBe("other");
    const bucketSum = Number(
      model.canonicalModel.allocation.reduce((acc, row) => acc + row.pct, 0).toFixed(1),
    );
    expect(bucketSum).toBe(100.0);
  });

  it("BUG-15: priceHistoryRanges exposes 1Y pill for a 364-day trading calendar window", () => {
    const pts = [
      { date: "2025-12-29", value: 100 },
      { date: "2026-06-15", value: 112 },
      { date: "2026-12-28", value: 120 },
    ];
    expect(priceHistoryRanges(pts)).toContain("1y");
  });

  it("Residual BUG-10: PortfolioAllocationBreakdown normalizes gross holdings to 100.0% ring when pending/margin reduces net total", () => {
    const { container } = render(
      <PortfolioAllocationBreakdown
        data={[
          { name: "Equities", value: 925394.2 },
          { name: "Cash", value: 900226.92 },
        ]}
        totalValue={1752848.73}
        currency="USD"
        onSelectionChange={() => undefined}
      />,
    );
    expect(container.textContent).not.toContain("Reported category amounts exceed the portfolio value.");
    expect(container.textContent).not.toContain("52.8%");
    expect(container.textContent).not.toContain("51.4%");
    expect(container.textContent).toContain("50.7% of gross assets");
    expect(container.textContent).toContain("49.3% of gross assets");
    expect(screen.getByText(/Gross holdings total \$1,825,621\.12/i)).toBeTruthy();
    expect(screen.getByText("Gross assets")).toBeTruthy();
  });

  it("Residual BUG-10: demo portfolio-template.json total_value matches account_summary.ending_value and holdings sum", () => {
    const templatePath = path.join(process.cwd(), "public/demo-mode/portfolio-template.json");
    const raw = JSON.parse(fs.readFileSync(templatePath, "utf8")) as PortfolioData;
    const holdingsSum = Number(
      (raw.holdings ?? []).reduce((sum, h) => sum + Number(h.market_value ?? 0), 0).toFixed(2),
    );
    expect(raw.total_value).toBeCloseTo(holdingsSum, 2);
    expect(raw.account_summary?.ending_value).toBeCloseTo(holdingsSum, 2);
  });

  it("Residual BUG-08: extractAgentTurnSavedStockVerdicts merges vault + local decisions and prefers newest verdict", () => {
    const out = extractAgentTurnSavedStockVerdicts(
      {
        analysis_history: {
          AMZN: [
            {
              ticker: "AMZN",
              decision: "buy",
              final_statement: "Older buy statement",
              timestamp: "2026-12-20T10:00:00Z",
            },
          ],
          TSLA: [
            {
              ticker: "TSLA",
              decision: "reduce",
              final_statement: "Trim into strength",
              timestamp: "2026-12-28T10:00:00Z",
            },
          ],
        },
      },
      {
        AMZN: {
          decision: "hold",
          summary: "Fresh Hold verdict after 69% analysis",
          timestamp: "2026-12-29T07:10:00Z",
        },
      },
    );
    expect(out.AMZN).toEqual({
      decision: "HOLD",
      summary: "Fresh Hold verdict after 69% analysis",
      updated_at: "2026-12-29T07:10:00Z",
    });
    expect(out.TSLA?.decision).toBe("SELL");
  });
});
