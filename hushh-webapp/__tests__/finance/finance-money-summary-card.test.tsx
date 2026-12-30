import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FinanceMoneySummaryCard } from "@/components/finance/cards/finance-money-summary-card";
import type { PortfolioData } from "@/components/finance/types/portfolio";
import { publishPublicStockQuotes } from "@/lib/finance/public-quote-cache";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";

import { KaiFinancialResourceService } from "@/lib/finance/finance-financial-resource";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const USER_ID = "owner-live-wait";

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ userId: USER_ID }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: true,
    vaultKey: "fixture",
    vaultOwnerToken: "fixture",
  }),
}));

vi.mock("@/lib/services/public-stock-quote", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/public-stock-quote")>();
  return {
    ...actual,
    loadPublicStockQuotesBatch: vi.fn().mockResolvedValue({}),
  };
});

describe("FinanceMoneySummaryCard live-quote wait fallback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(KaiFinancialResourceService, "readForAnswer").mockImplementation(() => new Promise(() => {}));
    CacheService.getInstance().clear();
    publishPublicStockQuotes([
      {
        symbol: "TSLA",
        price: 395.18,
        changePct: 0.47,
        quotedAt: "2026-12-21T18:00:00Z",
        source: "public_market_quotes",
        stale: false,
        delayed: false,
      },
    ]);
  });

  afterEach(() => {
    cleanup();
    CacheService.getInstance().clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const saved = {
    total_value: 200, cash_balance: 200,
    account_info: { currency: "USD" },
    account_summary: { ending_value: 200, cash_balance: 200 },
    holdings: [{ symbol: "CASH", quantity: 200, price: 1, market_value: 200, is_cash_equivalent: true }],
  } as PortfolioData;

  it.each([true, false])("settles a superseded balance read with prior paint=%s", async (warm) => {
    let resolve!: (value: null) => void;
    vi.mocked(KaiFinancialResourceService.readForAnswer).mockReturnValueOnce(
      new Promise<null>((done) => { resolve = done; }),
    );
    const cache = CacheService.getInstance();
    const key = CACHE_KEYS.KAI_FINANCIAL_RESOURCE(USER_ID);
    if (warm) cache.set(key, { userId: USER_ID, activePortfolio: saved }, 1);
    vi.advanceTimersByTime(10);
    render(<FinanceMoneySummaryCard />);
    expect(Boolean(screen.queryByTestId("finance-home-money-summary"))).toBe(warm);
    act(() => KaiFinancialResourceService.invalidate(USER_ID));
    await act(async () => resolve(null));
    act(() => cache.set(key, { userId: USER_ID, activePortfolio: saved }));
    expect(Boolean(screen.queryByTestId("finance-home-money-summary"))).toBe(warm);
    expect(Boolean(screen.queryByTestId("finance-home-money-cta"))).toBe(!warm);
    act(() => advanceVaultSessionEpoch());
    expect(screen.queryByTestId("finance-home-money-summary")).toBeNull();
  });

  it("does not substitute a legacy portfolio when the active source is empty", () => {
    const cache = CacheService.getInstance();
    cache.set(CACHE_KEYS.PORTFOLIO_DATA(USER_ID), saved);
    cache.set(CACHE_KEYS.KAI_FINANCIAL_RESOURCE(USER_ID), { userId: USER_ID, activePortfolio: null });
    render(<FinanceMoneySummaryCard />);
    expect(screen.queryByTestId("finance-home-money-summary")).toBeNull();
  });

  it("exits loading after 1200ms when global cache has unrelated quotes and portfolio holding is unpriced", () => {
    const portfolio: PortfolioData = {
      account_info: { currency: "USD", statement_period_end: "2026-10-31" },
      account_summary: { ending_value: 14500, cash_balance: 2000 },
      total_value: 14500,
      cash_balance: 2000,
      holdings: [
        {
          symbol: "UNPRICED",
          name: "Unpriced Equity Corp",
          quantity: 100,
          price: 125,
          market_value: 12500,
          cost_basis: 10000,
          unrealized_gain_loss: 2500,
          unrealized_gain_loss_pct: 25,
          asset_type: "equity",
        },
        {
          symbol: "CASH",
          name: "US Dollar Cash",
          quantity: 2000,
          price: 1,
          market_value: 2000,
          is_cash_equivalent: true,
          asset_type: "cash",
        },
      ],
    };
    CacheService.getInstance().set(CACHE_KEYS.PORTFOLIO_DATA(USER_ID), portfolio);

    render(<FinanceMoneySummaryCard />);

    expect(screen.getByTestId("finance-home-money-summary")).toBeTruthy();
    expect(screen.getByTestId("finance-home-money-basis")).not.toHaveTextContent(/Updating/);
    expect(screen.getByTestId("finance-home-total-value").textContent).toBe("$14,500.00");

    act(() => {
      vi.advanceTimersByTime(400);
      publishPublicStockQuotes([
        {
          symbol: "NVDA",
          price: 142.5,
          changePct: 1.1,
          quotedAt: "2026-12-21T18:01:00Z",
          source: "public_market_quotes",
          stale: false,
          delayed: false,
        },
      ]);
    });
    expect(screen.getByTestId("finance-home-money-basis")).not.toHaveTextContent(/Updating/);

    act(() => {
      vi.advanceTimersByTime(850);
    });

    expect(screen.getByTestId("finance-home-money-basis")).not.toHaveTextContent(/Updating/);
    expect(screen.getByTestId("finance-home-money-summary")).toBeTruthy();
    expect(screen.getByTestId("finance-home-total-value").textContent).toBe("$14,500.00");
  });

  it("renders immediately without loading when holdings are cash-equivalent or CUSIP-only", () => {
    const portfolio: PortfolioData = {
      account_info: { currency: "USD", statement_period_end: "2026-10-31" },
      account_summary: { ending_value: 52345.67, cash_balance: 41379.82 },
      total_value: 52345.67,
      cash_balance: 41379.82,
      holdings: [
        {
          symbol: "SPAXX",
          name: "Fidelity Money Market",
          quantity: 41379.82,
          price: 1,
          market_value: 41379.82,
          is_cash_equivalent: true,
          asset_type: "cash",
        },
        {
          symbol: "912828ZT0",
          name: "US Treasury Note",
          quantity: 10,
          price: 1096.585,
          market_value: 10965.85,
          identifier_type: "cusip",
          asset_type: "fixed income",
        },
      ],
    };
    CacheService.getInstance().set(CACHE_KEYS.PORTFOLIO_DATA(USER_ID), portfolio);

    render(<FinanceMoneySummaryCard />);

    expect(screen.getByTestId("finance-home-money-basis")).not.toHaveTextContent(/Updating/);
    expect(screen.getByTestId("finance-home-money-summary")).toBeTruthy();
    expect(screen.getByTestId("finance-home-total-value").textContent).toBe("$52,345.67");
  });

  it("shows the balance at once for an unflagged USD row while unrelated tickers are cached", () => {
    const portfolio: PortfolioData = {
      account_info: { currency: "USD", statement_period_end: "2026-10-31" },
      account_summary: { ending_value: 8000, cash_balance: 8000 },
      total_value: 8000,
      cash_balance: 8000,
      holdings: [
        {
          symbol: "USD",
          name: "US Dollar Sweep",
          quantity: 8000,
          price: 1,
          market_value: 8000,
          asset_type: "other",
        },
      ],
    };
    CacheService.getInstance().set(CACHE_KEYS.PORTFOLIO_DATA(USER_ID), portfolio);

    render(<FinanceMoneySummaryCard />);

    // USD Sweep has "sweep" in name -> isLiveQuotableHolding is false -> renders immediately without getting stuck.
    expect(screen.getByTestId("finance-home-money-basis")).not.toHaveTextContent(/Updating/);
    expect(screen.getByTestId("finance-home-money-summary")).toBeTruthy();
    expect(screen.getByTestId("finance-home-total-value").textContent).toBe("$8,000.00");
  });

  it("keeps the statement label when currency mismatch keeps hasLivePricing false despite cached quotes", () => {
    const portfolio: PortfolioData = {
      account_info: { currency: "EUR", statement_period_end: "2026-10-31" },
      account_summary: { ending_value: 5000, cash_balance: 0 },
      total_value: 5000,
      cash_balance: 0,
      holdings: [
        {
          symbol: "SAP",
          name: "SAP SE",
          quantity: 25,
          price: 200,
          market_value: 5000,
          currency: "EUR",
          asset_type: "equity",
        },
      ],
    };
    CacheService.getInstance().set(CACHE_KEYS.PORTFOLIO_DATA(USER_ID), portfolio);

    render(<FinanceMoneySummaryCard />);

    expect(screen.getByTestId("finance-home-money-basis")).not.toHaveTextContent(/Updating/);
    expect(screen.getByTestId("finance-home-money-summary")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1250);
    });

    expect(screen.getByTestId("finance-home-money-basis")).not.toHaveTextContent(/Updating/);
    expect(screen.getByTestId("finance-home-money-summary")).toBeTruthy();
  });

  it("moves from the statement to live prices as soon as a holding quote arrives", () => {
    const portfolio: PortfolioData = {
      account_info: { currency: "USD", statement_period_end: "2026-10-31" },
      account_summary: { ending_value: 19743.17, cash_balance: 12345.68 },
      total_value: 19743.17,
      cash_balance: 12345.68,
      holdings: [
        {
          symbol: "SBSI",
          name: "Southside Bancshares Inc.",
          quantity: 213,
          price: 34.73,
          market_value: 7397.49,
          cost_basis: 6390,
          unrealized_gain_loss: 1007.49,
          unrealized_gain_loss_pct: 15.77,
          asset_type: "equity",
        },
        {
          symbol: "CASH",
          name: "Cash",
          quantity: 12345.68,
          price: 1,
          market_value: 12345.68,
          is_cash_equivalent: true,
          asset_type: "cash",
        },
      ],
    };
    CacheService.getInstance().set(CACHE_KEYS.PORTFOLIO_DATA(USER_ID), portfolio);

    render(<FinanceMoneySummaryCard />);

    expect(screen.getByTestId("finance-home-money-basis")).not.toHaveTextContent(/Updating/);
    expect(screen.getByTestId("finance-home-total-value").textContent).toBe("$19,743.17");

    act(() => {
      publishPublicStockQuotes([
        {
          symbol: "SBSI",
          price: 28.56,
          changePct: -1.1,
          quotedAt: "2026-12-21T18:05:00Z",
          source: "public_market_quotes",
          stale: false,
          delayed: false,
        },
      ]);
    });

    expect(screen.getByTestId("finance-home-money-basis")).not.toHaveTextContent(/Updating/);
    expect(screen.getByTestId("finance-home-money-summary")).toBeTruthy();
    expect(screen.getByTestId("finance-home-money-basis").textContent).toBe("Live prices");
    expect(screen.getByTestId("finance-home-total-value").textContent).toBe("$18,428.96");
  });
});
