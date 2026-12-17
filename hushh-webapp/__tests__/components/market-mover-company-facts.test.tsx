import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarketMoverDetailSurface } from "@/components/finance/cards/market-mover-detail-surface";
import { resetMarketCurrency, setMarketCurrencyRate, setMarketCurrencyRegion } from "@/lib/finance/market-currency-store";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { readKaiCompanyFacts } from "@/lib/services/finance-company-facts-read";
import type { KaiMarketCompanyFacts } from "@/lib/services/api-service";

const { fetchFacts } = vi.hoisted(() => ({ fetchFacts: vi.fn() }));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getKaiMarketCompanyFacts: fetchFacts, getKaiStockPriceHistory: async () => ({ points: [], stale: false, retrievedAt: null }) },
}));
vi.mock("@/lib/services/public-stock-quote", () => ({ loadPublicStockQuote: async () => null }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultOwnerToken: null }) }));
const user = "fixture-account";
const data = (symbol: string): KaiMarketCompanyFacts => ({
  market: "IN", symbol, provider_symbol: symbol + ".NS", currency: "INR", market_cap: 120000000, pe_ratio: 12, pb_ratio: 3,
  financial_period_end: "2025-03-31", source: "Fixture provider", retrieved_at: new Date(Date.now()).toISOString(), summary: symbol + " makes widgets.",
});
const view = (symbol: string | null, market: "US" | "IN" = "IN", owner = user) => <MarketMoverDetailSurface
  userId={owner} onClose={() => {}} selection={symbol ? { market, row: { symbol, companyName: symbol, price: 85, changePct: 1 } } : null} />;
const lookup = (field: string) => within(screen.getByRole("region", { name: "Company facts" }))
  .getByText(field, { exact: true }).nextElementSibling?.textContent;
function pending() {
  let resolve!: (value: Record<string, KaiMarketCompanyFacts>) => void;
  const promise = new Promise<Record<string, KaiMarketCompanyFacts>>(r => { resolve = r; });
  return { promise, resolve };
}
afterEach(() => { cleanup(); CacheService.getInstance().clear(); resetMarketCurrency(); fetchFacts.mockReset(); vi.restoreAllMocks(); });

describe("market mover company details", () => {
  it("loads only an opened listing; switches cancel the previous read and late results cannot replace the selection", async () => {
    const a = pending(), b = pending();
    fetchFacts.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const { rerender } = render(view(null));
    expect(fetchFacts).not.toHaveBeenCalled();
    rerender(view("SBILIFE"));
    expect(screen.getByText("Loading company facts…")).toBeVisible();
    expect(screen.getByText("Loading company profile…")).toBeVisible();
    const first = fetchFacts.mock.calls[0]![0];
    expect(first).toEqual({ userId: user, symbols: ["SBILIFE"], market: "IN", signal: expect.any(AbortSignal) });
    rerender(view("ETERNAL"));
    expect(first.signal.aborted).toBe(true);
    act(() => {
      setMarketCurrencyRegion(user, "IN");
      setMarketCurrencyRate({ rate: 88, asOf: "2026-12-01", stale: false });
    });
    await act(async () => { b.resolve({ ETERNAL: data("ETERNAL") }); });
    expect(screen.getByText("Full company profile")).toBeVisible();
    expect(lookup("Market cap")).toMatch(/^₹12(?:\.0+)?\s*Cr$/);
    expect(lookup("P/E (TTM)")).toBe("12.00×");
    expect(lookup("Debt / equity")).toBe("Unavailable");
    expect(lookup("Financial period end")).toBe("2025-03-31");
    expect(screen.getByText(/Fixture provider · Retrieved/)).toBeVisible();
    await act(async () => { a.resolve({ SBILIFE: data("SBILIFE") }); });
    expect(screen.queryByText(/SBILIFE makes widgets/)).toBeNull();
    rerender(view(null)); rerender(view("ETERNAL"));
    expect(fetchFacts).toHaveBeenCalledTimes(2);
    expect(lookup("P/B")).toBe("3.00×");
  });

  it("rejects a legacy unqualified US response in India, retries on reopen and isolates market and owner caches", async () => {
    const old = { symbol: "INFY", pe_ratio: 23, summary: "Legacy US-listed depositary receipt." };
    const next = pending();
    fetchFacts.mockResolvedValueOnce({ INFY: old }).mockReturnValueOnce(next.promise).mockResolvedValueOnce({ INFY: old }).mockResolvedValueOnce({});
    const { rerender } = render(view("INFY"));
    await screen.findByText("A company summary is unavailable right now.");
    expect(screen.queryByText(old.summary)).toBeNull();
    expect(lookup("P/E (TTM)")).toBe("Unavailable");
    rerender(view(null)); rerender(view("INFY"));
    expect(screen.getByText("Loading company facts…")).toBeVisible();
    await act(async () => next.resolve({ INFY: { ...data("INFY"), provider_symbol: "INFY.BO" } }));
    expect(lookup("P/E (TTM)")).toBe("Unavailable");
    rerender(view("INFY", "US"));
    await screen.findByText("Full company profile");
    expect(lookup("P/E (TTM)")).toBe("23.00×");
    rerender(view("INFY", "US", "different-owner"));
    await screen.findByText("A company summary is unavailable right now.");
    expect(lookup("P/E (TTM)")).toBe("Unavailable");
    expect(fetchFacts).toHaveBeenCalledTimes(4);
  });

  it("keeps current-listing stale evidence through refresh failure but drops expired fallback", async () => {
    const time = Date.now(), cache = CacheService.getInstance(), now = vi.spyOn(Date, "now").mockReturnValue(time);
    cache.set(CACHE_KEYS.KAI_MARKET_COMPANY_FACTS(user, "IN", "SBILIFE"), data("SBILIFE"), 100);
    now.mockReturnValue(time + 120);
    fetchFacts.mockRejectedValue(new Error("offline"));
    const { rerender } = render(view("SBILIFE"));
    await screen.findByText(/Fixture provider · Retrieved.*Cached/);
    expect(lookup("P/B")).toBe("3.00×");
    rerender(view(null)); now.mockReturnValue(time + 25 * 3600000); rerender(view("SBILIFE"));
    await screen.findByText("A company summary is unavailable right now.");
    expect(lookup("P/B")).toBe("Unavailable");
  });

  it("does not extend an already stale server observation beyond its original receipt time", async () => {
    const previousDay = new Date(Date.now() - 25 * 3_600_000).toISOString();
    fetchFacts.mockResolvedValue({ SBILIFE: { ...data("SBILIFE"), stale: true, retrieved_at: previousDay } });
    render(view("SBILIFE"));
    await screen.findByText("A company summary is unavailable right now.");
    expect(lookup("Market cap")).toBe("Unavailable");
  });

  it("preserves partial fundamentals without assigning a currency or period the provider omitted", async () => {
    fetchFacts.mockResolvedValue({ ETERNAL: { ...data("ETERNAL"), currency: null, financial_period_end: null, summary: null } });
    render(view("ETERNAL"));
    await screen.findByText("A company summary is unavailable right now.");
    expect(lookup("P/B")).toBe("3.00×");
    expect(lookup("Market cap")).toBe("Unavailable");
    expect(lookup("Financial period end")).toBe("Unavailable");
  });

  it("retries a partial quote after 30 seconds and preserves the full observation through a later quote-only refresh", async () => {
    const symbol = "ETERNAL", complete = data(symbol);
    const partial = { ...complete, summary: null, financial_period_end: null, pb_ratio: null, partial: true };
    const start = Date.now(), now = vi.spyOn(Date, "now").mockReturnValue(start);
    fetchFacts.mockResolvedValueOnce({ ETERNAL: partial }).mockResolvedValueOnce({ ETERNAL: complete })
      .mockResolvedValueOnce({ ETERNAL: partial });
    const { rerender } = render(view(symbol));
    await screen.findByText("A company summary is unavailable right now.");
    expect(lookup("P/B")).toBe("Unavailable");
    rerender(view(null)); now.mockReturnValue(start + 29_000); rerender(view(symbol));
    expect(fetchFacts).toHaveBeenCalledTimes(1);
    rerender(view(null)); now.mockReturnValue(start + 31_000); rerender(view(symbol));
    await screen.findByText("Full company profile");
    expect(lookup("P/B")).toBe("3.00×");
    rerender(view(null)); now.mockReturnValue(start + 3_600_000); rerender(view(symbol));
    await act(async () => {});
    expect(fetchFacts).toHaveBeenCalledTimes(3);
    expect(screen.getByText(/Fixture provider · Retrieved.*Cached/)).toBeVisible();
    expect(screen.getByText("Full company profile")).toBeVisible();
    expect(lookup("P/B")).toBe("3.00×");
  });

  it("encodes the region and literal M&M, retaining the existing default US URL", async () => {
    const request = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ facts: {} }));
    await readKaiCompanyFacts({ userId: user, symbols: ["M&M"], market: "IN" }, "fixture", request);
    await readKaiCompanyFacts({ userId: user, symbols: ["AAPL"] }, "fixture", request);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "/api/finance/market/company-facts/fixture-account?symbols=M%26M&market=IN",
      "/api/finance/market/company-facts/fixture-account?symbols=AAPL",
    ]);
  });
});
