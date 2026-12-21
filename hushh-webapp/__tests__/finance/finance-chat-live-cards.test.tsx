import { describe, expect, it } from "vitest";
import { buildPortfolioDataModel } from "@/lib/a2ui/vault-finance-hydration";
import { repricePortfolioWithLiveQuotes } from "@/lib/finance/use-portfolio-live-quotes";
import type { KaiFinancialResource } from "@/lib/finance/finance-financial-resource";

describe("Chat inline portfolio A2UI card live repricing (R22 / R27)", () => {
  it("hydrates live-repriced totals, holdings, and Live market prices label instead of stale snapshot values", () => {
    const stalePortfolio = {
      account_info: { currency: "USD", statement_period_end: "2026-10-31" },
      account_summary: { ending_value: 19743.17, cash_balance: 12345.68 },
      total_value: 19743.17,
      cash_balance: 12345.68,
      holdings: [
        {
          symbol: "CASH",
          name: "Cash",
          quantity: 12345.68,
          price: 1,
          market_value: 12345.68,
          is_cash_equivalent: true,
        },
        {
          symbol: "SBSI",
          name: "Southside Bancshares Inc.",
          quantity: 213,
          price: 34.73,
          market_value: 7397.49,
          cost_basis: 6390.0,
          unrealized_gain_loss: 1007.49,
          unrealized_gain_loss_pct: 15.77,
          asset_type: "equity",
        },
      ],
    };

    const liveValuation = repricePortfolioWithLiveQuotes(stalePortfolio, {
      SBSI: {
        symbol: "SBSI",
        price: 28.56,
        changePct: -1.1,
        quotedAt: "2026-12-21T16:30:00Z",
        source: "public_market_quotes",
        stale: false,
        delayed: false,
      },
    });
    expect(liveValuation.hasLivePricing).toBe(true);

    const resource = {
      activeSource: "plaid",
      activePortfolio: liveValuation.portfolio,
      statementSnapshots: [],
      activeStatementSnapshotId: null,
      financialDomain: {},
    } as unknown as KaiFinancialResource;

    const model = buildPortfolioDataModel(resource, true);
    expect(String(model.asOfLabel)).toContain("Live market prices");
    expect(String(model.totalValue)).toBe("$18,428.96");
    const rows = model.holdingsRows as string[][];
    const sbsiRow = rows.find((row) => row[0] === "SBSI");
    expect(sbsiRow).toBeDefined();
    expect(sbsiRow?.[3]).toBe("$6,083.28");
  });
});
