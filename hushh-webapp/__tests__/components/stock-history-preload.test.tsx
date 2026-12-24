import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StockHistoryPanel } from "@/components/finance/charts/stock-history-panel";
import type { StockPriceHistory } from "@/lib/finance/price-history";
import { createStockHistoryResource } from "@/lib/finance/stock-history-resource";
import { ApiService } from "@/lib/services/api-service";
import { CacheService } from "@/lib/services/cache-service";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { getKaiStockPriceHistory: vi.fn() } }));
vi.mock("@/components/finance/charts/price-history-chart", () => ({
  PriceHistoryChart: ({ data }: { data: StockPriceHistory["points"] }) => <div>Last close {data.at(-1)?.value}</div>,
}));

const read = vi.mocked(ApiService.getKaiStockPriceHistory);
const signal = () => new AbortController().signal;
const series = (last: number): StockPriceHistory => ({
  points: [{ date: "2026-12-07T14:30:00Z", value: 12 }, { date: "2026-12-08T14:30:00Z", value: last }],
  retrievedAt: new Date().toISOString(), stale: false,
});

beforeEach(() => {
  read.mockReset();
  CacheService.getInstance().clear();
});
afterEach(() => vi.useRealTimers());

describe("selected and preloaded stock history", () => {
  it("shares an in-flight preview with a click and renders a reopened chart immediately", async () => {
    const { load } = createStockHistoryResource("owner", "US");
    let resolve!: (data: StockPriceHistory) => void;
    read.mockImplementation(() => new Promise(done => { resolve = done; }));
    load.prefetch?.("AGXI");
    expect(read).toHaveBeenCalledTimes(1);
    const panel = render(<StockHistoryPanel symbol="AGXI" loadHistory={load} />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => resolve(series(77)));
    expect(screen.getByText("Last close 77")).toBeTruthy();
    panel.unmount();
    const reopened = render(<StockHistoryPanel symbol="AGXI" loadHistory={load} />);
    expect(screen.getByText("Last close 77")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(1);
    reopened.unmount();
  });

  it("caps speculative traffic while allowing an explicit selection to start", async () => {
    const { load, cancel } = createStockHistoryResource("owner", "IN");
    read.mockImplementation((_user, _symbol, abort) => new Promise((_resolve, reject) => {
      abort?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    for (const symbol of ["SBILIFE", "ETERNAL", "M&M"]) load.prefetch?.(symbol);
    expect(read).toHaveBeenCalledTimes(2);
    const selected = load("M&M", signal());
    expect(read).toHaveBeenCalledTimes(3);
    cancel();
    await expect(selected).rejects.toThrow("Aborted");
    expect(read.mock.calls.every(call => call[2]?.aborted)).toBe(true);
  });

  it("isolates listings and users and ignores a late response after switching", async () => {
    const { load } = createStockHistoryResource("owner", "US");
    let resolveFirst!: (data: StockPriceHistory) => void;
    read.mockImplementationOnce(() => new Promise(done => { resolveFirst = done; }));
    read.mockResolvedValueOnce(series(41));
    const panel = render(<StockHistoryPanel symbol="A" loadHistory={load} />);
    panel.rerender(<StockHistoryPanel symbol="B" loadHistory={load} />);
    expect(await screen.findByText("Last close 41")).toBeTruthy();
    await act(async () => resolveFirst(series(999)));
    expect(screen.queryByText("Last close 999")).toBeNull();
    expect(createStockHistoryResource("owner", "IN").load.peek?.("B")).toBeUndefined();
    expect(createStockHistoryResource("other", "US").load.peek?.("B")).toBeUndefined();
    panel.unmount();
  });

  it("retains a dated chart during a transient outage and enforces the stale time limit", async () => {
    vi.useFakeTimers();
    const { load } = createStockHistoryResource("owner", "US");
    read.mockResolvedValueOnce(series(77));
    await load("AGXI", signal());
    read.mockRejectedValue(new Error("provider timeout"));
    const previous = await load("AGXI", signal(), true);
    expect(previous).toMatchObject({ stale: true, points: series(77).points });
    vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);
    expect(load.peek?.("AGXI")).toBeUndefined();
    await expect(load("AGXI", signal())).rejects.toThrow("provider timeout");
  });
});
