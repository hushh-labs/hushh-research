import { fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  secureRead: vi.fn(),
  secureWrite: vi.fn(),
  secureInvalidate: vi.fn(),
  prepareDomainWriteContext: vi.fn(),
  getDomainStaleFirst: vi.fn(),
  peekCachedFullBlob: vi.fn(),
  peekCachedEncryptedBlob: vi.fn(),
  loadDomainData: vi.fn(),
  getMarketHomeStaleFirst: vi.fn(),
  loadPublicStockQuote: vi.fn(),
  loadPublicStockQuotesBatch: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("@/lib/services/secure-resource-cache-service", () => ({
  SecureResourceCacheService: {
    read: mocks.secureRead,
    write: mocks.secureWrite,
    invalidateResource: mocks.secureInvalidate,
  },
}));

vi.mock("@/lib/pkm/pkm-domain-resource", () => ({
  PkmDomainResourceService: {
    prepareDomainWriteContext: mocks.prepareDomainWriteContext,
    getStaleFirst: mocks.getDomainStaleFirst,
    peek: () => null,
  },
}));

vi.mock("@/lib/services/personal-knowledge-model-service", () => ({
  PersonalKnowledgeModelService: {
    peekCachedFullBlob: mocks.peekCachedFullBlob,
    peekCachedEncryptedBlob: mocks.peekCachedEncryptedBlob,
    loadDomainData: mocks.loadDomainData,
  },
}));

vi.mock("@/lib/finance/finance-market-home-resource", () => ({
  KaiMarketHomeResourceService: {
    getStaleFirst: mocks.getMarketHomeStaleFirst,
  },
}));

vi.mock("@/lib/services/public-stock-quote", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/public-stock-quote")>();
  const loader = Object.assign(
    (...args: unknown[]) => mocks.loadPublicStockQuote(...args),
    { live: (...args: unknown[]) => mocks.loadPublicStockQuote(...args) },
  );
  return {
    ...actual,
    loadPublicStockQuote: loader,
    loadPublicStockQuotesBatch: mocks.loadPublicStockQuotesBatch,
  };
});

vi.mock("@/lib/finance/use-live-market-quotes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/finance/use-live-market-quotes")>();
  return {
    ...actual,
    isMarketSessionOpen: () => false,
    useLiveMarketQuotes: () => ({ quotes: {}, flashBySymbol: {} }),
  };
});

vi.mock("@/lib/cache/request-audit-log", () => ({ logRequestAudit: vi.fn() }));
vi.mock("@/lib/observability/growth", () => ({ trackGrowthFunnelStepCompleted: vi.fn() }));

import { applyConnectionLink, applySnapshot } from "@/lib/finance/plaid-vault/projection";
import { buildVaultPlaidStatus } from "@/lib/finance/plaid-vault/vault-sync";
import { KaiFinancialResourceService } from "@/lib/finance/finance-financial-resource";
import { usePortfolioSources } from "@/lib/finance/brokerage/use-portfolio-sources";
import {
  clearPublicStockQuoteCacheForTest,
  isFresherPublicStockQuote,
  peekCachedPublicStockQuote,
  publishPublicStockQuotes,
} from "@/lib/finance/public-quote-cache";
import {
  extractTickerMarketSnapshotFromKaiHome,
  fetchLatestMarketSnapshot,
  getLatestMarketSnapshotFromCache,
} from "@/lib/finance/market-snapshot";
import { RiaPicksList } from "@/components/finance/cards/renaissance-market-list";
import { StockDetailContent } from "@/components/finance/cards/stock-detail-content";
import { CacheService } from "@/lib/services/cache-service";
import type { KaiHomeInsightsV2, KaiHomeRenaissanceItem } from "@/lib/services/api-service";
import type { PublicStockQuote } from "@/lib/services/public-stock-quote";
import { FIRST_PLATYPUS, NOW, firstPlatypusSnapshot } from "../lib/plaid-vault/fixtures";

function buildStatementAndPlaidDomain(activeSource: "statement" | "plaid" | null) {
  const statementPortfolio = {
    total_value: 410018.75,
    cash_balance: 18450.25,
    holdings: [
      { symbol: "AAPL", name: "Apple Inc.", quantity: 200, market_value: 48000 },
      { symbol: "MSFT", name: "Microsoft Corp.", quantity: 100, market_value: 42000 },
    ],
  };
  const base: Record<string, unknown> = {
    portfolio: statementPortfolio,
    sources: {
      ...(activeSource ? { active_source: activeSource } : {}),
      statement: {
        active_snapshot_id: "stmt-dec",
        snapshots: [
          {
            id: "stmt-dec",
            imported_at: "2026-12-10T00:00:00.000Z",
            canonical_v2: statementPortfolio,
          },
        ],
      },
    },
  };
  const linked = applyConnectionLink(
    base,
    {
      item_id: "item_fp",
      access_token: "access-sandbox-fp",
      institution: FIRST_PLATYPUS,
      products: ["investments"],
    },
    NOW,
  );
  return applySnapshot(linked, "item_fp", firstPlatypusSnapshot("item_fp", "fp"), NOW);
}

describe("Finance UX polish regressions (Items 1-3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    CacheService.getInstance().clear();
    clearPublicStockQuoteCacheForTest();
    mocks.peekCachedFullBlob.mockReturnValue(null);
    mocks.peekCachedEncryptedBlob.mockReturnValue({ dataVersion: 11 });
    mocks.loadDomainData.mockResolvedValue(null);
    mocks.loadPublicStockQuotesBatch.mockResolvedValue({});
  });

  afterEach(() => {
    CacheService.getInstance().clear();
    clearPublicStockQuoteCacheForTest();
  });

  describe("Item 1: zero Plaid flash when saved statement is active", () => {
    it("respects stored active_source='statement' across buildVaultPlaidStatus, KaiFinancialResourceService, secure cache hydration, and usePortfolioSources", async () => {
      const domain = buildStatementAndPlaidDomain("statement");
      mocks.loadDomainData.mockResolvedValue(domain);

      const plaidStatus = buildVaultPlaidStatus(domain, "owner-1");
      expect(plaidStatus?.source_preference).toBe("statement");

      const primed = KaiFinancialResourceService.primeFromFinancialDomain({
        userId: "owner-1",
        financialDomain: domain,
      });
      expect(primed?.activeSource).toBe("statement");
      expect(primed?.activePortfolio?.total_value).toBe(410018.75);
      expect(primed?.plaidPortfolio?.holdings?.length).toBeGreaterThan(0);

      // Even if a pre-fix encrypted device cache serialized activeSource="plaid",
      // hydrateFromSecureCache must re-derive the authoritative statement selection.
      mocks.secureRead.mockResolvedValueOnce({
        ...primed,
        activeSource: "plaid",
        activePortfolio: primed?.plaidPortfolio,
      });
      CacheService.getInstance().clear();
      const hydrated = await KaiFinancialResourceService.hydrateFromSecureCache({
        userId: "owner-1",
        vaultKey: "vk-1",
      });
      expect(hydrated?.activeSource).toBe("statement");
      expect(hydrated?.activePortfolio?.total_value).toBe(410018.75);

      // usePortfolioSources seeds synchronously on frame 0 from the cached resource
      // without flashing Plaid or entering a loading state.
      const { result } = renderHook(() =>
        usePortfolioSources({
          userId: "owner-1",
          vaultOwnerToken: "vot-1",
          vaultKey: "vk-1",
        }),
      );
      expect(result.current.isLoading).toBe(false);
      expect(result.current.activeSource).toBe("statement");
      expect(result.current.activePortfolio?.total_value).toBe(410018.75);
    });

    it("still defaults to Plaid when active_source is explicitly plaid or unset", () => {
      const explicitPlaid = buildStatementAndPlaidDomain("plaid");
      expect(buildVaultPlaidStatus(explicitPlaid, "owner-2")?.source_preference).toBe("plaid");
      expect(
        KaiFinancialResourceService.primeFromFinancialDomain({
          userId: "owner-2",
          financialDomain: explicitPlaid,
        })?.activeSource,
      ).toBe("plaid");

      const unsetSource = buildStatementAndPlaidDomain(null);
      expect(buildVaultPlaidStatus(unsetSource, "owner-3")?.source_preference).toBe("plaid");
      expect(
        KaiFinancialResourceService.primeFromFinancialDomain({
          userId: "owner-3",
          financialDomain: unsetSource,
        })?.activeSource,
      ).toBe("plaid");
    });
  });

  describe("Item 2: instant quote seeding and fallback for live analysis header", () => {
    it("extracts quotes from renaissance_list/pick_rows and seeds immediately from the shared public quote cache", () => {
      const fromPicks = extractTickerMarketSnapshotFromKaiHome(
        {
          renaissance_list: [
            {
              symbol: "TSLA",
              quote_symbol: "TSLA",
              company_name: "Tesla, Inc.",
              price: 375.19,
              change_pct: 3.2,
              quoted_at: "2026-12-17T21:22:00Z",
            },
          ],
        } as unknown as KaiHomeInsightsV2,
        "TSLA",
      );
      expect(fromPicks).toMatchObject({
        ticker: "TSLA",
        last_price: 375.19,
        change_pct: 3.2,
        observed_at: "2026-12-17T21:22:00Z",
      });

      publishPublicStockQuotes([
        {
          symbol: "TSLA",
          price: 376.19,
          changePct: 3.47,
          quotedAt: "2026-12-17T21:30:00Z",
          source: "Yahoo Chart (Batch)",
          stale: false,
          delayed: false,
        },
      ]);

      const cached = getLatestMarketSnapshotFromCache("owner-1", "TSLA");
      expect(cached).toMatchObject({
        ticker: "TSLA",
        last_price: 376.19,
        change_pct: 3.47,
      });
    });

    it("fetches live public stock quote when market_home does not contain the searched ticker", async () => {
      mocks.getMarketHomeStaleFirst.mockResolvedValue({
        watchlist: [],
        spotlights: [],
        movers: { active: [], gainers: [], losers: [] },
      });
      mocks.loadPublicStockQuote.mockResolvedValue({
        symbol: "TSLA",
        price: 375.19,
        changePct: 3.2,
        quotedAt: "2026-12-17T22:00:00Z",
        source: "Yahoo Chart (Batch)",
        stale: false,
        delayed: false,
      });

      const snapshot = await fetchLatestMarketSnapshot({
        userId: "owner-1",
        ticker: "TSLA",
        vaultOwnerToken: "vot-1",
      });
      expect(snapshot).toMatchObject({
        ticker: "TSLA",
        last_price: 375.19,
        change_pct: 3.2,
        observed_at: "2026-12-17T22:00:00Z",
      });
    });
  });

  describe("Item 3: unified quote delta across detail header, quick view, and market list", () => {
    it("never regresses a newer SPY quote (+2.72%) backwards to an older batch quote (+2.31%) in cache or Quick view", async () => {
      const newer: PublicStockQuote = {
        symbol: "SPY",
        price: 715.11,
        changePct: 2.72,
        quotedAt: "2026-12-17T22:58:00Z",
        source: "Yahoo Chart (Batch)",
        stale: false,
        delayed: false,
      };
      const older: PublicStockQuote = {
        symbol: "SPY",
        price: 712.25,
        changePct: 2.31,
        quotedAt: "2026-12-17T22:15:00Z",
        source: "Yahoo Chart (Batch)",
        stale: true,
        delayed: false,
      };

      publishPublicStockQuotes([newer]);
      expect(isFresherPublicStockQuote(newer, older)).toBe(false);
      publishPublicStockQuotes([older]);
      expect(peekCachedPublicStockQuote("SPY")?.changePct).toBe(2.72);

      const spyRow: KaiHomeRenaissanceItem = {
        symbol: "SPY",
        quote_symbol: "SPY",
        company_name: "SPDR S&P 500 ETF Trust",
        sector: "Broad Market ETF",
        tier: "",
        price: 715.11,
        change_pct: 2.72,
        quoted_at: "2026-12-17T22:58:00Z",
        as_of: "2026-12-17T22:58:00Z",
        source_tags: [],
        degraded: false,
      };

      const loadStaleQuote = vi.fn(async () => older);
      render(<StockDetailContent row={spyRow} loadQuote={loadStaleQuote} />);

      await waitFor(() => expect(loadStaleQuote).toHaveBeenCalledOnce());

      const quoteRegion = within(screen.getByRole("region", { name: "Stock quote" }));
      expect(quoteRegion.getByText("$715.11")).toBeTruthy();
      expect(quoteRegion.getByText("+2.72%")).toBeTruthy();

      const quickView = screen.getByTestId("stock-detail-sowhat-line");
      expect(quickView.textContent).toContain("+2.72%");
      expect(quickView.textContent).not.toContain("+2.31%");
    });

    it("propagates a fresher detail quote (+2.72%) to Quick view and back to the Market list row", async () => {
      const olderSpyRow: KaiHomeRenaissanceItem = {
        symbol: "SPY",
        quote_symbol: "SPY",
        company_name: "SPDR S&P 500 ETF Trust",
        sector: "Broad Market ETF",
        tier: "",
        price: 712.25,
        change_pct: 2.31,
        quoted_at: "2026-12-17T22:15:00Z",
        as_of: "2026-12-17T22:15:00Z",
        source_tags: [],
        degraded: false,
      };
      const fresherSpyQuote: PublicStockQuote = {
        symbol: "SPY",
        price: 715.11,
        changePct: 2.72,
        quotedAt: "2026-12-17T22:58:00Z",
        source: "Yahoo Chart (Batch)",
        stale: false,
        delayed: false,
      };
      const loadFreshQuote = vi.fn(async () => fresherSpyQuote);

      render(<RiaPicksList rows={[olderSpyRow]} loadQuote={loadFreshQuote} />);

      const listRowBefore = screen.getByTestId("market-pick-row");
      expect(listRowBefore.textContent).toContain("+2.31%");

      fireEvent.click(listRowBefore);
      const dialog = within(await screen.findByRole("dialog", { name: "SPDR S&P 500 ETF Trust" }));

      await waitFor(() => {
        expect(within(dialog.getByRole("region", { name: "Stock quote" })).getByText("+2.72%")).toBeTruthy();
      });
      expect(dialog.getByTestId("stock-detail-sowhat-line").textContent).toContain("+2.72%");
      expect(dialog.getByTestId("stock-detail-sowhat-line").textContent).not.toContain("+2.31%");

      fireEvent.click(dialog.getByRole("button", { name: "Close detail panel" }));
      await waitFor(() => {
        expect(screen.getByTestId("market-pick-row").textContent).toContain("$715.11");
        expect(screen.getByTestId("market-pick-row").textContent).toContain("+2.72%");
      });
    });
  });
});
