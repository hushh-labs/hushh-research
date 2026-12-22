import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StockDetailContent } from "@/components/finance/cards/stock-detail-content";
import { StockHistoryPanel, type StockHistoryLoader } from "@/components/finance/charts/stock-history-panel";
import { getCompanyLogoUrl } from "@/components/finance/shared/symbol-avatar";
import {
  isLiveQuotableHolding,
  usePortfolioLiveQuotesStatus,
} from "@/lib/finance/use-portfolio-live-quotes";
import type { KaiHomeRenaissanceItem } from "@/lib/services/api-service";

describe("Converged Dev Finance 100% QA polish regressions (#10926)", () => {
  afterEach(() => {
    cleanup();
  });

  it("R27: StockHistoryPanel hides raw Yahoo Chart (Batch) machine labels in chart footer", async () => {
    const loader = vi.fn(async () => ({
      points: [
        { date: "2026-12-19", value: 720.0 },
        { date: "2026-12-20", value: 727.4 },
        { date: "2026-12-21", value: 731.82 },
      ],
      stale: false,
      retrievedAt: "2026-12-21T21:15:00Z",
      source: "Yahoo Chart (Batch)",
    })) as unknown as StockHistoryLoader;

    render(<StockHistoryPanel symbol="SPY" loadHistory={loader} />);

    const footer = await screen.findByText(/Market data/i);
    expect(footer.textContent).not.toContain("Yahoo Chart");
  });

  it("N11: StockDetailContent displays Hold badge on Quick View and chart for analyzed TSLA and preliminary SPY", async () => {
    const loader = vi.fn(async () => ({
      points: [
        { date: "2026-12-19", value: 390.0 },
        { date: "2026-12-21", value: 394.27 },
      ],
      stale: false,
      retrievedAt: "2026-12-21T21:15:00Z",
      source: "Yahoo Chart (Batch)",
    })) as unknown as StockHistoryLoader;

    const tslaRow: KaiHomeRenaissanceItem = {
      symbol: "TSLA",
      company_name: "Tesla, Inc.",
      price: 394.27,
      change_pct: 0.24,
    };

    render(
      <StockDetailContent
        row={tslaRow}
        loadHistory={loader}
        savedDecision={{
          decision: "hold",
          summary: "Hold TSLA at $394.27 while watching margins.",
          timestamp: "2026-12-21T21:20:00Z",
        }}
      />,
    );

    expect(screen.getByTestId("stock-detail-decision-line").textContent).toBe("Hold");
    const chartBadge = await screen.findByTestId("price-chart-decision-badge");
    expect(chartBadge.textContent).toBe("Hold");

    cleanup();

    const spyRow: KaiHomeRenaissanceItem = {
      symbol: "SPY",
      company_name: "SPDR S&P 500 ETF Trust",
      price: 731.82,
      change_pct: 0.61,
    };

    render(<StockDetailContent row={spyRow} loadHistory={loader} />);
    expect(screen.getByTestId("stock-detail-decision-line").textContent).toBe("Hold");
    const spyChartBadge = await screen.findByTestId("price-chart-decision-badge");
    expect(spyChartBadge.textContent).toBe("Hold");
  });

  it("skips remote logo URLs for 529 plan IDs, CUSIPs, and OCC options while keeping public tickers", () => {
    expect(getCompanyLogoUrl({ symbol: "NHX105509", name: "Fidelity 529" })).toBeNull();
    expect(getCompanyLogoUrl({ symbol: "NFLX180201C00355000", name: "NFLX Call" })).toBeNull();
    expect(getCompanyLogoUrl({ symbol: "QDQ13Y459", name: "US Treasury Bill" })).toBeNull();
    expect(getCompanyLogoUrl({ symbol: "QQQ", name: "Invesco QQQ Trust" })).toBe("/api/market/logo/QQQ.png");
    expect(getCompanyLogoUrl({ symbol: "BRK-B", name: "Berkshire Hathaway" })).toBe("/api/market/logo/BRK-B.png");
    expect(getCompanyLogoUrl({ symbol: "TITAN.NS", name: "Titan Company" })).toBe("/api/market/logo/TITAN.NS.png");
  });

  it("skips live quote batch fetches for 529 plan IDs, CUSIPs, and OCC options", () => {
    expect(isLiveQuotableHolding({ symbol: "NHX105509", name: "529 Plan", quantity: 10, price: 100, market_value: 1000 })).toBe(false);
    expect(isLiveQuotableHolding({ symbol: "NFLX180201C00355000", name: "NFLX Option", quantity: 1, price: 10, market_value: 10 })).toBe(false);
    expect(isLiveQuotableHolding({ symbol: "QDQ13Y459", name: "Treasury", quantity: 1, price: 100, market_value: 100 })).toBe(false);
    expect(isLiveQuotableHolding({ symbol: "SBSI", name: "Southside Bancshares", quantity: 213, price: 28.56, market_value: 6083.28 })).toBe(true);
    expect(isLiveQuotableHolding({ symbol: "SPY", name: "SPDR S&P 500 ETF", quantity: 1, price: 731.82, market_value: 731.82 })).toBe(true);
    expect(isLiveQuotableHolding({ symbol: "BRK.B", name: "Berkshire Hathaway", quantity: 1, price: 450, market_value: 450 })).toBe(true);
  });

  it("usePortfolioLiveQuotesStatus reports isSettling=false immediately when holdings have no quotable tickers", () => {
    function Probe() {
      const { isSettling } = usePortfolioLiveQuotesStatus([
        { symbol: "NHX105509", name: "529 Plan", quantity: 10, price: 100, market_value: 1000 },
      ]);
      return <span data-testid="settling-state">{String(isSettling)}</span>;
    }

    render(<Probe />);
    expect(screen.getByTestId("settling-state").textContent).toBe("false");
  });
});
