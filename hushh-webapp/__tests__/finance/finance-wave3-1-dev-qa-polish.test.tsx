import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/people/advisor-1",
}));

import { buildPlaidDataModel, buildPortfolioDataModel } from "@/lib/a2ui/vault-finance-hydration";
import { toSecurityRecord } from "@/lib/finance/plaid-vault/snapshot-records";
import { toPortfolioData } from "@/lib/finance/plaid-vault/projection";
import { isCashEquivalentHolding } from "@/lib/finance/holding-validation";
import { derivePortfolioRiskBucket } from "@/lib/finance/portfolio-risk";
import { getStatementSnapshotOptions } from "@/lib/finance/brokerage/financial-sources";
import { resolveLocalPortfolioPosition } from "@/lib/finance/local-portfolio-position";
import { QuickPersonaForm } from "@/components/finance/onboarding/quick-persona-form";
import { PersonProfileHero } from "@/components/connections/person-profile-hero";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import type { KaiFinancialResource } from "@/lib/finance/finance-financial-resource";

describe("Wave 3.1 live Dev QA & Jhumma PDF fixes", () => {
  it("hydrates PlaidCashFlow from real Plaid depository accounts & monthly cashflow instead of brokerage cash", () => {
    const resource = {
      userId: "owner-1",
      activeSource: "plaid",
      statementSnapshots: [],
      activeStatementSnapshotId: null,
      availableSources: ["plaid"],
      financialDomain: {
        accounts: {
          schema: "plaid-accounts-v1",
          cash_in_bank: 61589,
          total_depository_balance: 62589,
          account_count: 2,
          institution_count: 1,
          as_of: "2026-12-17",
          items: [
            {
              institution_name: "First Gingham Credit Union",
              account_name: "Plaid Checking",
              account_type: "Checking",
              current_balance: 110,
              available_balance: 100,
              currency: "USD",
            },
            {
              institution_name: "First Gingham Credit Union",
              account_name: "Plaid Money Market",
              account_type: "Money Market",
              current_balance: 43200,
              available_balance: 43200,
              currency: "USD",
            },
          ],
        },
        cashflow: {
          schema: "plaid-cashflow-v1",
          liquid_cash: 61589,
          current_monthly_income: 500,
          current_monthly_spend: 190,
          current_monthly_net: 310,
        },
      },
      activePortfolio: {
        holdings: [
          {
            symbol: "CASH",
            name: "Brokerage Cash",
            market_value: 12345.67,
            is_cash_equivalent: true,
            currency: "USD",
          },
          {
            symbol: "BTC",
            name: "Bitcoin",
            market_value: 115.57,
            is_cash_equivalent: true,
            currency: "USD",
          },
        ],
      },
    } as unknown as KaiFinancialResource;

    const model = buildPlaidDataModel(resource, true);
    expect(model.availableCash).toBe("$61,589.00");
    expect(model.inflows30d).toBe("$500.00");
    expect(model.outflows30d).toBe("$190.00");
    expect(model.accountCount).toBe("2");
    expect(model.inflows30d).not.toBe("In Vault Mirror");
    expect(model.accountsRows).toEqual([
      ["First Gingham Credit Union", "Plaid Checking", "Checking", "$110.00"],
      ["First Gingham Credit Union", "Plaid Money Market", "Money Market", "$43,200.00"],
    ]);
  });

  it("hydrates currency-less CSV statements in Chat Portfolio overview while preserving mixed-currency safety", () => {
    const csvResource = {
      userId: "owner-1",
      activeSource: "statement",
      activeStatementSnapshotId: "snap-1",
      statementSnapshots: [{ id: "snap-1", fileName: "jhumma_qa_aggressive_portfolio.csv", label: "jhumma_qa_aggressive_portfolio.csv" }],
      activePortfolio: {
        holdings: [
          {
            symbol: "NVDA",
            name: "NVIDIA Corp",
            quantity: 400,
            price: 411.09,
            market_value: 164436,
            cost_basis: 72000,
            unrealized_gain_loss: 92436,
          },
          {
            symbol: "CASH",
            name: "Cash and Sweep Deposit",
            quantity: 41379.82,
            price: 1,
            market_value: 41379.82,
            cost_basis: 41379.82,
            is_cash_equivalent: true,
          },
        ],
      },
    } as unknown as KaiFinancialResource;

    const model = buildPortfolioDataModel(csvResource, true);
    expect(model.totalValue).toBe("$205,815.82");
    expect(model.investedValue).toBe("$164,436.00");
    expect(model.costBasisValue).toBe("$72,000.00");
    expect(model.cashValue).toBe("$41,379.82");
    const rows = model.holdingsRows as string[][];
    expect(rows[0]?.[4]).not.toBe("--");
    expect(rows[0]?.[4]).toMatch(/%$/);

    // Mixed explicit currencies (USD + INR) must still refuse unsafe summing.
    const mixedResource = {
      ...csvResource,
      activePortfolio: {
        holdings: [
          { symbol: "AAPL", name: "Apple", quantity: 10, price: 200, market_value: 2000, currency: "USD" },
          { symbol: "TCS", name: "TCS", quantity: 10, price: 4000, market_value: 40000, currency: "INR" },
        ],
      },
    } as unknown as KaiFinancialResource;
    const mixedModel = buildPortfolioDataModel(mixedResource, true);
    expect(mixedModel.totalValue).toBe("Unavailable");
  });

  it("excludes cryptocurrencies (BTC) from Cash equivalents while keeping CASH true", () => {
    const btcSec = toSecurityRecord({
      security_id: "sec-btc",
      ticker_symbol: "BTC",
      name: "Bitcoin",
      type: "cash",
      is_cash_equivalent: true,
    });
    expect(btcSec.is_cash_equivalent).toBe(false);
    expect(btcSec.type).toBe("cryptocurrency");

    expect(
      isCashEquivalentHolding({
        symbol: "BTC",
        name: "Bitcoin",
        quantity: 0.001,
        price: 115570,
        market_value: 115.57,
        is_cash_equivalent: true,
      }),
    ).toBe(false);

    expect(
      isCashEquivalentHolding({
        symbol: "CASH",
        name: "U S Dollar",
        quantity: 1000,
        price: 1,
        market_value: 1000,
        is_cash_equivalent: true,
      }),
    ).toBe(true);
  });

  it("aligns 52.8% cash+bonds portfolio risk to moderate/balanced so advisor fit matches PortfolioPersona", () => {
    const plaidBalancedHoldings = [
      { symbol: "CASH", name: "U S Dollar", market_value: 12461.25, is_cash_equivalent: true },
      { symbol: "BND", name: "Bond Fund", market_value: 968.92, asset_type: "fixed_income" },
      { symbol: "SBSI", name: "Southside Bancshares Inc.", market_value: 7397.0, sector: "Financials" },
      { symbol: "EWZ", name: "iShares MSCI Brazil ETF", market_value: 4619.23, asset_type: "etf" },
    ];
    expect(derivePortfolioRiskBucket(plaidBalancedHoldings)).toBe("moderate");
  });

  it("uses CSV filename in statement snapshot switcher labels when brokerage is absent", () => {
    const options = getStatementSnapshotOptions({
      sources: {
        statement: {
          snapshots: [
            {
              id: "s1",
              imported_at: "2026-12-17T00:15:00.000Z",
              source: { file_name: "jhumma_qa_aggressive_portfolio.csv" },
            },
            {
              id: "s2",
              imported_at: "2026-12-17T00:10:00.000Z",
              source: { file_name: "jhumma_qa_conservative_dividend.csv" },
            },
          ],
        },
      },
    });
    expect(options[0]?.label).toContain("jhumma_qa_aggressive_portfolio.csv");
    expect(options[1]?.label).toContain("jhumma_qa_conservative_dividend.csv");
    expect(options[0]?.label).not.toBe(options[1]?.label);
  });

  it("does not display green Verified label alongside Not Currently Registered on advisor profiles", () => {
    render(
      <PersonProfileHero
        profile={{
          displayName: "Andrew Stephen Williams",
          verifiedRole: "Registered investment adviser",
          advisorDetails: {
            crd: "1037916",
            firmName: "Not Currently Registered",
            locality: "Naples, FL",
            feeSummary: "Flat · AUM %",
            bio: "Former financial professional.",
          },
        }}
        primaryActions={<button type="button">Connect</button>}
      />,
    );

    expect(screen.getByTestId("advisor-not-currently-registered-badge")).toHaveTextContent(
      "IAPD record · Not currently registered",
    );
    const trustText = screen.getByTestId("advisor-profile-trust-summary").textContent ?? "";
    expect(trustText).toContain("CRD 1037916");
    expect(trustText).toContain("IAPD record only");
    expect(trustText).not.toContain("Verified · No reviews yet");
  });

  it("preserves spot crypto ETF investability and debate eligibility while keeping spot BTC out of Cash", () => {
    const ibit = toSecurityRecord({
      security_id: "sec_ibit",
      ticker_symbol: "IBIT",
      name: "iShares Bitcoin Trust",
      type: "etf",
      subtype: "etf",
      is_cash_equivalent: false,
      close_price: 55.2,
    });
    const curBtc = toSecurityRecord({
      security_id: "sec_cur_btc",
      ticker_symbol: "CUR:BTC",
      name: "Bitcoin",
      type: "cash",
      is_cash_equivalent: true,
      close_price: 94000,
    });

    expect(ibit.type).toBe("etf");
    expect(ibit.is_cash_equivalent).toBe(false);
    expect(curBtc.type).toBe("cryptocurrency");
    expect(curBtc.is_cash_equivalent).toBe(false);

    const projected = toPortfolioData({
      connections_v1: {
        item_1: {
          item_id: "item_1",
          institution_id: "ins_1",
          institution_name: "Brokerage",
          status: "connected",
          last_refreshed_at: "2026-12-17T00:00:00.000Z",
        },
      },
      accounts_v1: {
        acct_1: {
          account_id: "acct_1",
          item_id: "item_1",
          name: "Brokerage",
          type: "investment",
          subtype: "brokerage",
          mask: "1234",
          balances: { current: 15000, available: 0, iso_currency_code: "USD" },
        },
      },
      securities_v1: {
        sec_ibit: ibit,
        sec_cur_btc: curBtc,
      },
      holdings_v1: {
        "item_1:acct_1:sec_ibit": {
          item_id: "item_1",
          account_id: "acct_1",
          security_id: "sec_ibit",
          quantity: 100,
          institution_price: 55.2,
          institution_value: 5520,
          cost_basis: 5000,
          iso_currency_code: "USD",
          institution_price_as_of: "2026-12-17",
        },
        "item_1:acct_1:sec_cur_btc": {
          item_id: "item_1",
          account_id: "acct_1",
          security_id: "sec_cur_btc",
          quantity: 0.1,
          institution_price: 94000,
          institution_value: 9400,
          cost_basis: 9000,
          iso_currency_code: "USD",
          institution_price_as_of: "2026-12-17",
        },
      },
    });

    const ibitRow = projected?.holdings.find((h) => h.symbol === "IBIT");
    const btcRow = projected?.holdings.find((h) => h.security_id === "sec_cur_btc");
    expect(ibitRow?.asset_class).toBe("etf");
    expect(ibitRow?.is_cash_equivalent).toBe(false);
    expect(ibitRow?.is_investable).toBe(true);
    expect(ibitRow?.debate_eligible).toBe(true);
    expect(btcRow?.asset_class).toBe("cryptocurrency");
    expect(btcRow?.is_cash_equivalent).toBe(false);
    expect(btcRow?.is_investable).toBe(false);
  });

  it("preserves single explicit non-USD currency when view.currency is null alongside currency-less cash rows", () => {
    const resource = {
      userId: "owner-1",
      activeSource: "statement",
      statementSnapshots: [{ id: "snap-inr", imported_at: "2026-12-17T00:00:00Z" }],
      activeStatementSnapshotId: "snap-inr",
      availableSources: ["statement"],
      activePortfolio: {
        holdings: [
          { symbol: "INFY", name: "Infosys", quantity: 10, price: 1500, market_value: 15000, currency: "INR" },
          { symbol: "CASH", name: "Cash Sweep", quantity: 1, price: 5000, market_value: 5000, is_cash_equivalent: true },
        ],
      },
    } as unknown as KaiFinancialResource;

    const model = buildPortfolioDataModel(resource, true);
    expect(String(model.totalValue)).toContain("₹");
  });

  it("disables QuickPersonaForm Save profile when Clear answers resets to 0 of 3 answered", () => {
    render(
      <QuickPersonaForm
        initial={{
          investment_horizon: "short_term",
          drawdown_response: "buy_more",
          loss_capacity: "essentials",
        }}
        onSave={vi.fn(async () => ({}))}
        onDone={vi.fn()}
      />,
    );

    const saveBtn = screen.getByRole("button", { name: "Save profile" });
    expect(saveBtn).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Clear answers" }));
    expect(screen.getByText("0 of 3 answered")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save profile" })).toBeDisabled();
  });

  it("reprices resolveLocalPortfolioPosition against live quote instead of stale statement value", () => {
    const cache = CacheService.getInstance();
    cache.set(CACHE_KEYS.PORTFOLIO_DATA("owner-live-pos"), {
      total_value: 100000,
      holdings: [
        {
          symbol: "NVDA",
          name: "NVIDIA",
          quantity: 240,
          price: 144.8,
          market_value: 34752,
          cost_basis: 21180,
        },
        {
          symbol: "CASH",
          name: "Cash Sweep",
          quantity: 1,
          price: 65248,
          market_value: 65248,
          is_cash_equivalent: true,
        },
      ],
    });

    const pos = resolveLocalPortfolioPosition({
      userId: "owner-live-pos",
      isVaultUnlocked: true,
      symbol: "NVDA",
      livePrice: 141.41,
    });
    expect(pos?.hasPortfolio).toBe(true);
    expect(pos && "owned" in pos && pos.owned).toBe(true);
    if (pos && "owned" in pos && pos.owned) {
      expect(pos.marketValue).toBeCloseTo(33938.4, 2);
      expect(pos.isLiveRepriced).toBe(true);
    }
    cache.clear();
  });
});
