import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { canonicalizeSectorLabel, resolveEquitySector } from "@/lib/finance/sector-classification";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { StockQuoteHeader } from "@/components/finance/cards/stock-quote-header";
import { StockDetailContent } from "@/components/finance/cards/stock-detail-content";
import { AnalysisHistoryList } from "@/components/finance/views/analysis-history-list";

vi.mock("@/lib/capacitor/platform", () => ({ isNative: () => false }));
vi.mock("@/lib/runtime/settings", () => ({ resolveRuntimeBackendUrl: () => "" }));
vi.mock("@/lib/finance/use-live-market-quotes", () => ({
  formatLiveSecondsAgo: () => "just now",
  isMarketSessionOpen: () => false,
  useLiveMarketQuotes: () => ({ quotes: {}, flashBySymbol: {} }),
}));

describe("Finance 200x QA polish: sectors, logos, quote colors, copy, and history", () => {
  it("deduplicates Healthcare / Health Care and classifies Coca-Cola bottlers as Consumer Staples", () => {
    expect(canonicalizeSectorLabel("Healthcare")).toBe("Health Care");
    expect(canonicalizeSectorLabel("Health Care")).toBe("Health Care");
    expect(canonicalizeSectorLabel("Information Technology")).toBe("Technology");
    expect(canonicalizeSectorLabel("Financial Services")).toBe("Financials");
    expect(resolveEquitySector({ symbol: "CCEP", name: "COCA-COLA EUROPACIFIC PARTNERS plc", holdingSector: "Utilities" })).toBe("Consumer Staples");
    expect(resolveEquitySector({ symbol: "COKE", name: "Coca-Cola Consolidated, Inc.", holdingSector: "Utilities" })).toBe("Consumer Staples");
    expect(resolveEquitySector({ symbol: "ZTS", name: "Zoetis Inc", holdingSector: "Healthcare" })).toBe("Health Care");
  });

  it("keeps SymbolAvatar monogram visible until the mounted <img> decodes (zero blank white circles)", () => {
    const { container } = render(<SymbolAvatar symbol="GOOGL" name="Alphabet Inc" size="md" />);
    const avatar = container.querySelector('[data-symbol-avatar="true"]') as HTMLElement;
    const img = container.querySelector("img") as HTMLImageElement;
    expect(avatar).toBeTruthy();
    expect(img).toBeTruthy();
    // Local bundled marks always load eagerly so modals/lazy lists never stall.
    expect(img.getAttribute("loading")).toBe("eager");
    // Before onLoad fires, avatar stays pending with monogram visible (not blank white bg-white).
    expect(avatar.getAttribute("data-symbol-artwork")).toBe("pending");
    expect(avatar.textContent).toContain("GO");

    Object.defineProperty(img, "naturalWidth", { value: 32, configurable: true });
    fireEvent.load(img);
    expect(avatar.getAttribute("data-symbol-artwork")).toBe("loaded");
  });

  it("renders StockQuoteHeader percentage in semantic green/red without !important foreground override", () => {
    const { rerender } = render(
      <StockQuoteHeader
        row={{
          symbol: "SPY",
          company_name: "SPDR S&P 500 ETF Trust",
          price: 727.96,
          change_pct: -0.48,
        } as never}
      />,
    );
    const negEl = screen.getByTestId("stock-quote-change-pct");
    expect(negEl.textContent).toBe("-0.48%");
    expect(negEl.className).toContain("text-rose-600");
    expect(negEl.className).not.toContain("ui-text-row-label-emphasized");

    rerender(
      <StockQuoteHeader
        row={{
          symbol: "TSLA",
          company_name: "Tesla, Inc.",
          price: 392.53,
          change_pct: 0.25,
        } as never}
      />,
    );
    const posEl = screen.getByTestId("stock-quote-change-pct");
    expect(posEl.textContent).toBe("+0.25%");
    expect(posEl.className).toContain("text-emerald-600");
  });

  it("formats Quick View down moves without double minus or P/E jargon", () => {
    render(
      <StockDetailContent
        row={{
          symbol: "ELF",
          company_name: "e.l.f. Beauty, Inc.",
          price: 93.7,
          change_pct: -7.5,
        } as never}
        facts={{ pe_ratio: 66.0 } as never}
      />,
    );
    const summary = screen.getByTestId("stock-detail-sowhat-line").textContent || "";
    expect(summary).toContain("down 7.50% today");
    expect(summary).not.toContain("down -7.50%");
    expect(summary).not.toContain("P/E");
  });

  it("renders AnalysisHistoryList with symbol avatar, colored verdict badge, and resolved TSLA company subtitle", () => {
    const { container } = render(
      <AnalysisHistoryList
        entries={[
          {
            ticker: "TSLA",
            decision: "HOLD",
            confidence: 0.71,
            timestamp: "2026-12-22T16:18:00Z",
            raw_card: {},
          } as never,
        ]}
        onOpen={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(container.querySelector('[data-symbol-avatar="true"]')).toBeTruthy();
    expect(screen.getByText("Tesla, Inc.")).toBeTruthy();
    const badge = screen.getByTestId("history-decision-badge-TSLA");
    expect(badge.className).toContain("bg-amber-500/15");
  });
});
