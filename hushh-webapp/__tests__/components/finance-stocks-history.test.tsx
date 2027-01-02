import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { PortfolioReportAction } from "@/components/finance/cards/portfolio-report-action";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { AnalysisHistoryList } from "@/components/finance/views/analysis-history-list";
import { KaiStocksView } from "@/components/finance/views/finance-stocks-view";

const state = vi.hoisted(() => ({
  params: new URLSearchParams("tab=analysis"),
  market: {
    payload: null as { pick_rows: { symbol: string }[] } | null,
    loading: false,
    refreshing: false,
    error: null as string | null,
    loadInsights: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => state.params, usePathname: () => "/one/finance" }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: {} }));
vi.mock("@/components/finance/shared/finance-market-home-context", () => ({
  useKaiMarketHome: () => state.market,
}));
vi.mock("@/components/finance/cards/renaissance-market-list", () => ({
  RiaPicksList: ({ rows }: { rows: { symbol: string }[] }) => <div aria-label="Stock results">{rows.map(row => <span key={row.symbol}>{row.symbol}</span>)}</div>,
}));
vi.mock("@/components/app-ui/finance-control-surface", () => ({
  KaiControlSurface: ({ open, children, footer }: { open: boolean; children: ReactNode; footer?: ReactNode }) => open ? <div role="dialog">{children}{footer}</div> : null,
}));

beforeEach(() => {
  state.params = new URLSearchParams("tab=analysis");
  state.market.payload = null;
  state.market.loading = false;
  state.market.refreshing = false;
  state.market.error = null;
  state.market.loadInsights.mockClear();
});

describe("Stocks loading recovery", () => {
  it("retries a failed first load through the shared resource and prevents duplicate retries", () => {
    state.market.error = "Request failed";
    const { rerender } = render(<KaiStocksView history={<p>Saved entries</p>} />);
    expect(screen.getByRole("status")).toHaveTextContent("Stocks are temporarily unavailable.");
    fireEvent.click(screen.getByRole("button", { name: "Retry loading stocks" }));
    expect(state.market.loadInsights).toHaveBeenCalledExactlyOnceWith({ manual: true });
    state.market.loading = true;
    state.market.refreshing = true;
    rerender(<KaiStocksView history={<p>Saved entries</p>} />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading stocks");
    const retry = screen.getByRole("button", { name: "Retry loading stocks" });
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    expect(state.market.loadInsights).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Saved entries");
  });

  it("keeps saved stock rows visible across a failed refresh and clears the status after recovery", () => {
    state.market.payload = { pick_rows: [{ symbol: "MSFT" }] };
    state.market.error = "Request failed";
    const { rerender } = render(<KaiStocksView />);
    expect(screen.getByText("MSFT")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Some updates are temporarily unavailable.");
    fireEvent.click(screen.getByRole("button", { name: "Retry loading stocks" }));
    expect(state.market.loadInsights).toHaveBeenCalledExactlyOnceWith({ manual: true });
    state.market.error = null;
    state.market.refreshing = true;
    rerender(<KaiStocksView />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("MSFT")).toBeVisible();
    state.market.refreshing = false;
    rerender(<KaiStocksView />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry loading stocks" })).toBeNull();
    expect(screen.getByText("MSFT")).toBeVisible();
  });

  it("shows an unavailable status and retry action when loading finishes with no payload and no error", () => {
    render(<KaiStocksView history={<p>Saved entries</p>} />);
    expect(screen.getByRole("status")).toHaveTextContent("Stocks are temporarily unavailable.");
    fireEvent.click(screen.getByRole("button", { name: "Retry loading stocks" }));
    expect(state.market.loadInsights).toHaveBeenCalledExactlyOnceWith({ manual: true });
    expect(screen.getByRole("button", { name: "History" })).toBeVisible();
  });
});

describe("Stocks history intent", () => {
  it("opens requested history without the browser, unwinds Back, and releases the inactive pane", () => {
    const close = vi.fn();
    const props = { browseStocks: false, historyRequested: true, onHistoryClose: close, history: <p>Saved entries</p> };
    const { rerender } = render(<KaiStocksView {...props} />);
    expect(screen.getByRole("dialog")).toHaveTextContent("Saved entries");
    expect(unwindBackLayer("/one/finance", state.params)).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    state.params = new URLSearchParams("tab=market");
    rerender(<KaiStocksView {...props} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(unwindBackLayer("/one/finance", state.params)).toBe(false);
    state.params = new URLSearchParams("tab=analysis");
  });
  it("keeps the saved entries behind History even while public stocks are unavailable", () => {
    render(<KaiStocksView history={<p>Saved entries</p>} />);
    expect(screen.queryByText("Saved entries")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Saved entries");
  });
});


it("opens the dated analysis and keeps deletion in the actions menu", () => {
  const entry = { ticker: "TEST", timestamp: "2026-10-20T14:00:00Z", decision: "hold", confidence: 0.8, consensus_reached: true, agent_votes: {}, final_statement: "Saved analysis", raw_card: {}, companyName: "Test Company" };
  const onOpen = vi.fn(), onDelete = vi.fn();
  render(<AnalysisHistoryList entries={[entry]} onOpen={onOpen} onDelete={onDelete} />);
  const analysis = screen.getByRole("button", { name: "Open TEST analysis" });
  expect(analysis).toHaveTextContent(new Date(entry.timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }));
  expect(screen.queryByRole("button", { name: /versions/i })).toBeNull();
  fireEvent.click(analysis);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(entry);
  fireEvent.keyDown(screen.getByRole("button", { name: "Actions for TEST" }), { key: "Enter" });
  expect(screen.getAllByRole("menuitem")).toHaveLength(1);
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete this analysis" }));
  expect(onDelete).toHaveBeenCalledWith(entry);
});

it("shows a fully degraded saved run as review-only and preserves a partial HOLD", () => {
  const entry = {
    ticker: "HSY",
    timestamp: "2026-12-07T22:57:00Z",
    decision: "hold",
    confidence: 0,
    consensus_reached: false,
    agent_votes: {},
    final_statement: "The analysis could not produce a reliable recommendation for this run.",
    raw_card: {
      analysis_degraded: true,
      degraded_agents: ["valuation", "market sources", "fundamental", "sentiment"],
    },
  };
  const partial = {
    ...entry,
    ticker: "MSFT",
    confidence: 0.58,
    raw_card: { analysis_degraded: true, degraded_agents: ["valuation"] },
  };
  render(<AnalysisHistoryList entries={[entry, partial]} onOpen={vi.fn()} onDelete={vi.fn()} />);

  const limited = screen.getByRole("button", { name: "Open HSY analysis" });
  expect(limited).toHaveTextContent("REVIEW · Limited analysis");
  expect(limited).not.toHaveTextContent("0% confidence");
  const hold = screen.getByRole("button", { name: "Open MSFT analysis" });
  expect(hold).toHaveTextContent("HOLD · Limited analysis");
  expect(hold).toHaveTextContent("58% confidence");

  fireEvent.keyDown(screen.getByRole("combobox", { name: "Saved decision" }), { key: "Enter" });
  fireEvent.click(screen.getByRole("option", { name: "Review" }));
  expect(screen.getByRole("button", { name: "Open HSY analysis" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Open MSFT analysis" })).toBeNull();
});

it("exports the portfolio PDF directly on icon click and still unwinds report presentation on Back", () => {
  state.params = new URLSearchParams("tab=portfolio");
  const onExport = vi.fn();
  const model = mapPortfolioToDashboardViewModel({ account_summary: { ending_value: 100 } });
  const { unmount } = render(
    <PortfolioReportAction model={model} source="Statement" period="October" onExport={onExport} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Export portfolio PDF" }));
  expect(onExport).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
  unmount();

  const change = vi.fn();
  const reportPresentation = render(
    <PortfolioReportAction
      model={model}
      source="Statement"
      period="October"
      onExport={onExport}
      presentation={{ view: "report", change }}
    />,
  );
  expect(screen.getByRole("dialog")).toHaveTextContent("No value history is available");
  act(() => { expect(unwindBackLayer("/one/finance", state.params)).toBe(true); });
  expect(change).toHaveBeenCalledWith(null);
  reportPresentation.unmount();
  state.params = new URLSearchParams("tab=analysis");
});

it("pages more than 20 saved analyses through LongListEnd while keeping total count and search accurate", () => {
  const entries = Array.from({ length: 35 }, (_, index) => ({
    ticker: `T${String(index + 1).padStart(2, "0")}`,
    timestamp: "2026-10-20T14:00:00Z",
    decision: index % 2 === 0 ? "buy" : "hold",
    confidence: 0.8,
    consensus_reached: true,
    agent_votes: {},
    final_statement: "Saved analysis",
    raw_card: {},
    companyName: `Company ${index + 1}`,
  }));

  render(<AnalysisHistoryList entries={entries} onOpen={vi.fn()} onDelete={vi.fn()} />);

  expect(screen.getByText("35 companies")).toBeVisible();
  expect(screen.getAllByRole("button", { name: /^Open T\d+ analysis$/ })).toHaveLength(20);
  expect(screen.getByTestId("long-list-end")).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.getAllByRole("button", { name: /^Open T\d+ analysis$/ })).toHaveLength(35);
  expect(screen.queryByTestId("long-list-end")).toBeNull();

  // Search still matches rows past index 20.
  fireEvent.change(screen.getByLabelText("Search saved analyses"), { target: { value: "T35" } });
  expect(screen.getByText("1 company")).toBeVisible();
  expect(screen.getAllByRole("button", { name: /^Open T\d+ analysis$/ })).toHaveLength(1);
});
