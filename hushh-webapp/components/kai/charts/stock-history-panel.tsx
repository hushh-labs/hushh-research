"use client";

import { useEffect, useState } from "react";
import { PriceHistoryChart } from "./price-history-chart";
import type { StockPriceHistory } from "@/lib/kai/price-history";
import type { StockHistoryLoader } from "@/lib/kai/stock-history-resource";
import { Button } from "@/lib/morphy-ux/button";

export type { StockHistoryLoader } from "@/lib/kai/stock-history-resource";

type PanelProps = {
  symbol: string; loadHistory?: StockHistoryLoader; active?: boolean; market?: "US" | "IN";
};

export function StockHistoryPanel({ active = true, market = "US", symbol, loadHistory }: PanelProps) {
  if (!active) return null;
  return <ActiveStockHistory key={`${market}:${symbol}`} market={market} symbol={symbol} loadHistory={loadHistory} />;
}

function ActiveStockHistory({ symbol, loadHistory, market = "US" }: PanelProps) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    load: StockHistoryLoader; attempt: number; data: StockPriceHistory;
  } | null>(null);
  const settled = result && result.load === loadHistory && result.attempt === attempt
    ? result.data : null;
  const history = settled ?? loadHistory?.peek?.(symbol);
  const singleClose = history?.points.length === 1 ? history.points[0] : undefined;
  const loading = Boolean(loadHistory) && !settled && (!history || (attempt > 0 && history.points.length < 2));
  useEffect(() => {
    if (!loadHistory) return;
    const controller = new AbortController();
    void loadHistory(symbol, controller.signal, attempt > 0).then(data => {
      if (!controller.signal.aborted) setResult({ load: loadHistory, attempt, data });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ load: loadHistory, attempt,
        data: { points: [], stale: true, retrievedAt: null, unavailableReason: "request_failed" } });
    });
    return () => controller.abort();
  }, [symbol, loadHistory, attempt]);

  if (loading) return <div role="status" className="flex h-56 items-center justify-center text-sm text-muted-foreground">Loading daily price history…</div>;
  if (!history || history.points.length < 2) return <div className="space-y-2 rounded-xl bg-muted/35 px-4 py-3">
    <p className="text-sm font-medium">Stock price history</p>
    <p className="text-xs leading-[18px] text-muted-foreground">
      {history?.unavailableReason === "unsupported_symbol" ? "Daily price history is not supported for this security."
        : history?.unavailableReason === "insufficient_observations" ? "This source has fewer than two daily prices for this security."
        : !loadHistory ? "Open a signed-in stock view to load its daily prices."
        : "Daily prices couldn’t load. Your current quote and saved holding are still available."}
    </p>
    {singleClose && <p className="text-xs text-muted-foreground">
      Recorded close {new Intl.NumberFormat(market === "IN" ? "en-IN" : "en-US", { style: "currency", currency: market === "IN" ? "INR" : "USD" }).format(singleClose.value)}
      {" · "}{new Date(singleClose.date).toLocaleDateString(undefined, { timeZone: market === "IN" ? "Asia/Kolkata" : "America/New_York" })}
    </p>}
    {loadHistory && history?.unavailableReason !== "unsupported_symbol" ? <Button size="sm" variant="none" effect="fade"
      onClick={() => setAttempt(value => value + 1)}>Retry price history</Button> : null}
  </div>;
  return <div className="space-y-2">
    <PriceHistoryChart data={history.points} label="Price history" animate={false} currency={market === "IN" ? "INR" : "USD"} timeZone={market === "IN" ? "Asia/Kolkata" : "America/New_York"} />
    <p className="text-xs leading-[18px] text-muted-foreground">
      {[history.source, history.historyBasis === "provider_continuity" ? "Provider symbol history may include a predecessor listing" : null, history.stale ? "Cached history" : history.cached ? "Saved daily history" : "Daily observations",
        history.retrievedAt && Number.isFinite(Date.parse(history.retrievedAt)) ? `Retrieved ${new Date(history.retrievedAt).toLocaleString()}` : null].filter(Boolean).join(" · ")}
    </p>
  </div>;
}
