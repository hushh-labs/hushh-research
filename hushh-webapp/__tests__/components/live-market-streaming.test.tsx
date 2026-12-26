import { act, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StockDetailContent, type StockHistoryLoader } from "@/components/finance/cards/stock-detail-content";
import { overlayLiveQuotesOntoMarketPayload, toIndexStripItems } from "@/components/finance/views/finance-market-preview-view";
import {
  formatLiveSecondsAgo,
  indiaMarketRefreshSession,
  isMarketSessionOpen,
} from "@/lib/finance/use-live-market-quotes";
import type { KaiHomeInsightsV2, KaiHomeRenaissanceItem } from "@/lib/services/api-service";
import type { PublicStockQuote, StockQuoteLoader } from "@/lib/services/public-stock-quote";

const aaplRow: KaiHomeRenaissanceItem = {
  symbol: "AAPL",
  quote_symbol: "AAPL",
  company_name: "Apple Inc",
  sector: "Technology",
  tier: "ACE",
  price: 240.1,
  change_pct: 0.45,
  source_tags: ["default"],
  degraded: false,
  as_of: "2026-10-22T15:00:00Z",
};

describe("Live market streaming & intraday chart sync", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("detects US and India regular market hours accurately", () => {
    // Thursday 15:00 UTC = 11:00 EDT (US Open) = 20:30 IST (India Closed)
    const usOpenTs = Date.parse("2026-10-22T15:00:00Z");
    expect(isMarketSessionOpen("US", usOpenTs)).toBe(true);
    expect(isMarketSessionOpen("IN", usOpenTs)).toBe(false);

    // Thursday 05:30 UTC = 01:30 EDT (US Closed) = 11:00 IST (India Open)
    const inOpenTs = Date.parse("2026-10-22T05:30:00Z");
    expect(isMarketSessionOpen("US", inOpenTs)).toBe(false);
    expect(isMarketSessionOpen("IN", inOpenTs)).toBe(true);
    expect(indiaMarketRefreshSession(inOpenTs)).toBe("2026-10-22");

    // Sunday
    const weekendTs = Date.parse("2026-10-25T15:00:00Z");
    expect(isMarketSessionOpen("US", weekendTs)).toBe(false);
    expect(isMarketSessionOpen("IN", weekendTs)).toBe(false);

    expect(formatLiveSecondsAgo(0)).toBe("Updated just now");
    expect(formatLiveSecondsAgo(4)).toBe("Updated 4s ago");
  });

  it("streams live 15s quotes into an open stock detail modal and updates the 1D intraday chart", async () => {
    vi.useFakeTimers();
    // Thursday 15:05:00 UTC = 11:05 AM EDT (US regular trading hours)
    vi.setSystemTime(new Date("2026-10-22T15:05:00Z"));

    const quotes: PublicStockQuote[] = [
      {
        symbol: "AAPL",
        price: 241.5,
        changePct: 1.05,
        quotedAt: "2026-10-22T15:05:00Z",
        source: "Yahoo Chart (Batch)",
        stale: false,
        delayed: false,
      },
      {
        symbol: "AAPL",
        price: 243.25,
        changePct: 1.78,
        quotedAt: "2026-10-22T15:05:02Z",
        source: "Yahoo Chart (Batch)",
        stale: false,
        delayed: false,
      },
    ];
    let callIdx = 0;
    const liveFn = vi.fn(async (_symbol: string, _signal: AbortSignal) => {
      const next = quotes[Math.min(callIdx, quotes.length - 1)]!;
      callIdx += 1;
      return next;
    });
    const loadQuote: StockQuoteLoader = Object.assign(
      vi.fn(async (symbol: string, signal: AbortSignal) => liveFn(symbol, signal)),
      { live: liveFn },
    );

    const dailyRead = vi.fn(async () => ({
      points: [
        { date: "2026-10-15", value: 235 },
        { date: "2026-10-16", value: 236.5 },
        { date: "2026-10-19", value: 238 },
        { date: "2026-10-20", value: 239 },
        { date: "2026-10-21", value: 240 },
        { date: "2026-10-22", value: 241 },
      ],
      stale: false,
      retrievedAt: "2026-10-22T15:05:00Z",
      source: "Yahoo Chart (Batch)",
    }));
    const intradayRead = vi.fn(async () => ({
      points: [
        { date: "2026-10-22T13:30:00Z", value: 239.0 },
        { date: "2026-10-22T14:00:00Z", value: 240.2 },
        { date: "2026-10-22T15:04:00Z", value: 241.0 },
      ],
      stale: false,
      retrievedAt: "2026-10-22T15:05:00Z",
      source: "Yahoo Chart (Intraday)",
    }));
    const loadHistory: StockHistoryLoader = Object.assign(dailyRead, {
      intraday: intradayRead,
    });

    render(
      <StockDetailContent
        row={aaplRow}
        loadQuote={loadQuote}
        loadHistory={loadHistory}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const quoteRegion = within(screen.getByRole("region", { name: "Stock quote" }));
    expect(quoteRegion.getByText("$241.50")).toBeTruthy();
    expect(quoteRegion.getByTestId("stock-quote-live-badge").textContent).toContain("Live");
    expect(intradayRead).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "1D" }).getAttribute("aria-pressed")).toBe("true");

    // Negative control: 2s elapsed does NOT re-poll under the 15s adaptive cadence.
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(liveFn).toHaveBeenCalledTimes(1);

    // Advance remaining 13s (15s total): live quote ticks up to $243.25 (+$4.25 vs 13:30 open $239.00)
    await act(async () => {
      vi.advanceTimersByTime(13000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(liveFn).toHaveBeenCalledTimes(2);
    expect(quoteRegion.getByText("$243.25")).toBeTruthy();
    expect(quoteRegion.getByText("+1.78%")).toBeTruthy();
    // 1D chart header delta reflects $243.25 - $239.00 = +$4.25
    expect(screen.getByText(/\+\$4\.25/)).toBeTruthy();
  });

  it("overlays live index and mover quotes onto Market Hub payload with aligned sparkline points", () => {
    const initial: KaiHomeInsightsV2 = {
      market_overview: [
        {
          label: "S&P 500",
          symbol: "^GSPC",
          value: 7081.64,
          delta_pct: -2.43,
          as_of: "2026-10-22T15:00:00Z",
          source: "Yahoo Chart (Batch)",
          degraded: false,
          sparkline: [7120, 7081.64],
          sparkline_points: [
            { t: 1761145000, p: 7120 },
            { t: 1761145200, p: 7081.64 },
          ],
        },
      ],
      movers: {
        gainers: [
          {
            symbol: "RELIANCE",
            company_name: "Reliance Industries",
            price: 2950,
            change_pct: 1.5,
            as_of: "2026-10-22T06:00:00Z",
            degraded: false,
          },
        ],
        losers: [],
      },
    } as unknown as KaiHomeInsightsV2;

    const updated = overlayLiveQuotesOntoMarketPayload(
      initial,
      {
        "^GSPC": {
          symbol: "^GSPC",
          price: 7095.25,
          changePct: -2.24,
          quotedAt: "2026-10-22T15:00:05Z",
          source: "Yahoo Chart (Batch)",
          stale: false,
          delayed: false,
        },
      },
      {
        "^GSPC": [{ t: 1761145205, p: 7095.25 }],
      },
      "US",
    );

    const [sp500] = toIndexStripItems(updated, "US");
    expect(sp500?.value).toBe("7,095.25");
    expect(sp500?.delta).toBe("-2.24%");
    expect(sp500?.sparkline).toEqual([7120, 7081.64, 7095.25]);
    expect(sp500?.sparklinePoints).toEqual([
      { t: 1761145000, p: 7120 },
      { t: 1761145200, p: 7081.64 },
      { t: 1761145205, p: 7095.25 },
    ]);

    const indiaUpdated = overlayLiveQuotesOntoMarketPayload(
      initial,
      {
        "RELIANCE.NS": {
          symbol: "RELIANCE.NS",
          price: 2968.4,
          changePct: 2.13,
          quotedAt: "2026-10-22T06:00:05Z",
          source: "Yahoo Chart (Batch)",
          stale: false,
          delayed: false,
        },
      },
      {},
      "IN",
    );
    expect(indiaUpdated?.movers?.gainers?.[0]?.price).toBe(2968.4);
    expect(indiaUpdated?.movers?.gainers?.[0]?.change_pct).toBe(2.13);
  });
});
