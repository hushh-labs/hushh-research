import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import {
  buildPortfolioDataModel,
  useA2uiVaultFinanceHydration,
} from "@/lib/a2ui/vault-finance-hydration";
import { repricePortfolioWithLiveQuotes } from "@/lib/finance/use-portfolio-live-quotes";
import {
  KaiFinancialResourceService,
  type KaiFinancialResource,
} from "@/lib/finance/finance-financial-resource";
import type { A2uiSurface } from "@/lib/a2ui/surface-store";

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ userId: "owner-qa-1", user: { uid: "owner-qa-1" } }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: true,
    vaultKey: "test-vault-key",
    vaultOwnerToken: "test-owner-token",
  }),
}));

vi.mock("@/lib/finance/use-portfolio-live-quotes", async () => {
  const actual = await vi.importActual<typeof import("@/lib/finance/use-portfolio-live-quotes")>(
    "@/lib/finance/use-portfolio-live-quotes",
  );
  return {
    ...actual,
    usePortfolioLiveQuotesStatus: () => ({ quotes: {}, isSettling: false }),
  };
});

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

  it("recovers from encrypted device cache on transient reload 500 instead of showing $0.00 No portfolio imported yet", async () => {
    const cachedResource = {
      activeSource: "plaid",
      activePortfolio: {
        total_value: 24281.56,
        cash_balance: 12345.68,
        holdings: [
          {
            symbol: "CASH",
            name: "U S Dollar",
            quantity: 12345.68,
            price: 1,
            market_value: 12345.68,
            is_cash_equivalent: true,
          },
          {
            symbol: "SBSI",
            name: "Southside Bancshares Inc.",
            quantity: 213,
            price: 28.59,
            market_value: 6089.67,
            price_basis: "live",
            asset_type: "equity",
          },
        ],
      },
      statementSnapshots: [],
      activeStatementSnapshotId: null,
      financialDomain: {},
    } as unknown as KaiFinancialResource;

    const peekSpy = vi.spyOn(KaiFinancialResourceService, "peek").mockReturnValue(null);
    const readSpy = vi
      .spyOn(KaiFinancialResourceService, "readForAnswer")
      .mockRejectedValue(new Error("HTTP 500"));
    const cacheSpy = vi
      .spyOn(KaiFinancialResourceService, "hydrateFromSecureCache")
      .mockResolvedValue(cachedResource);

    const surface = {
      surfaceId: "surf-portfolio-1",
      components: [],
      dataModel: { surfaceKind: "finance_portfolio" },
    } as unknown as A2uiSurface;

    const { result } = renderHook(() => useA2uiVaultFinanceHydration(surface));
    await waitFor(
      () => {
        const portfolio = result.current.dataModel.portfolio as Record<string, unknown> | undefined;
        expect(portfolio?.totalValue).toBe("$24,281.56");
      },
      { timeout: 3000 },
    );
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(cacheSpy).toHaveBeenCalledTimes(1);
    const portfolio = result.current.dataModel.portfolio as Record<string, unknown>;
    expect(String(portfolio.asOfLabel)).not.toContain("No portfolio imported yet");

    peekSpy.mockRestore();
    readSpy.mockRestore();
    cacheSpy.mockRestore();
  });

  it("shows temporary-unavailable state instead of $0.00 No portfolio imported yet when both network and cache fail", async () => {
    const peekSpy = vi.spyOn(KaiFinancialResourceService, "peek").mockReturnValue(null);
    const readSpy = vi
      .spyOn(KaiFinancialResourceService, "readForAnswer")
      .mockRejectedValue(new Error("HTTP 500"));
    const cacheSpy = vi
      .spyOn(KaiFinancialResourceService, "hydrateFromSecureCache")
      .mockResolvedValue(null);

    const surface = {
      surfaceId: "surf-portfolio-2",
      components: [],
      dataModel: { surfaceKind: "finance_portfolio" },
    } as unknown as A2uiSurface;

    const { result } = renderHook(() => useA2uiVaultFinanceHydration(surface));
    await waitFor(
      () => {
        const portfolio = result.current.dataModel.portfolio as Record<string, unknown> | undefined;
        expect(portfolio?.asOfLabel).toBe("Vault snapshot temporarily unavailable");
      },
      { timeout: 3000 },
    );
    const portfolio = result.current.dataModel.portfolio as Record<string, unknown>;
    expect(portfolio.totalValue).toBe("Unavailable");
    expect(String(portfolio.totalValue)).not.toBe("$0.00");

    peekSpy.mockRestore();
    readSpy.mockRestore();
    cacheSpy.mockRestore();
  });
});
